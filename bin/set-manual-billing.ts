#!/usr/bin/env node

// Usage: ./bin/set-manual-billing.ts --stage <name> --org-id <orgId> [--revert] [--execute]
//
// Moves an org onto manual billing: a sales agreement invoiced by hand, outside
// Stripe. The org's BillingTable row gets `subscriptionStatus = manual`, which
// gives it full access whatever its Stripe customer or leftover trial
// subscription does next. Nothing in Stripe is changed.
//
// --contract marks that manual row as a contract (`billingMode = contract`) and
// writes `--subscription-id`, the contract subscription usage reporting meters.
// Before that write it reads the subscription from Stripe. The subscription has
// to belong to the billing row's Stripe customer, that customer has to still
// exist, and the subscription has to be open with exactly one metered item on
// STRIPE_METER_EVENT_NAME (the meter the usage worker reports to). A missing
// customer on the row is a refusal. The status stays manual, so the account is
// still never auto-locked and never auto-canceled. Grace and cancellation
// markers are cleared. On `--execute` the check runs again immediately before
// the row write, then the org's tenants are set active, so a lock left from a
// trial or a grace period does not keep the customer out. On a row that is not
// manual yet, --contract moves it to manual as well. This script does not tag
// Stripe `billing_mode=contract`. A caller that does tags only after the row
// write.
//
// --revert ends manual billing the way a lapsed subscription ends: the row
// enters the paid grace period, the grace-period enforcer write-locks the
// tenants and disables them when it ends, and the customer can pay by card in
// the meantime. A row with billingMode=contract is refused and left as it is.
//
// Without --contract, the write only touches the billing row. An org that was
// in a grace period or canceled may still have write-locked or disabled
// tenants, and the run warns when it was; unlock those by hand.
//
// DRY RUN BY DEFAULT; --execute writes. A dry run still reads Stripe for
// --contract, and writes nothing. The write is conditioned on the status, the
// Stripe customer, and the subscription id the check read. A revert is also
// conditioned on the contract mark still being absent or still the value that
// was read. A row that changed in between is refused.
//
//   ./bin/set-manual-billing.ts --stage production --org-id <orgId>
//   ./bin/set-manual-billing.ts --stage production --org-id <orgId> --execute
//
// Table names come from `sst state export --stage` and AWS calls use your
// ambient credentials.

import { parseCli } from './lib/args.ts';

const cli = parseCli({
  script: './bin/set-manual-billing.ts',
  flags: ['--revert', '--contract'],
  options: ['--org-id', '--subscription-id'],
  help: [
    '--org-id <orgId>              Required. The org to move onto manual billing.',
    '--revert                      Move the org off manual billing into the paid grace period.',
    '--contract                    Mark the manual row as a contract after Stripe confirms it.',
    '--subscription-id <sub_...>   Required with --contract. The contract subscription to meter.',
    'STRIPE_METER_EVENT_NAME       Required with --contract. The meter the usage worker reports to.',
  ],
  runbook: 'bin/README.md',
});

import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import type { SubscriptionRecord } from '@filone/backend/src/lib/dynamo-records.ts';
import { isStripeResourceMissing } from '@filone/backend/src/lib/stripe-client.ts';
import { SubscriptionKeys } from '@filone/backend/src/lib/subscription-store.ts';
import Stripe from 'stripe';
import { decodeRow, text } from './lib/dynamo.ts';
import { readStageSecret } from './lib/forge-network.ts';
import {
  manualBillingExecuteFailure,
  planManualBilling,
  requireContractConversionInput,
  runContractConversion,
  runManualBillingUpdate,
} from './lib/manual-billing.ts';
import { setOrgTenantsActive } from './lib/stage-tenant-unlock.ts';
import { assertStageResources, awsRegionForStage, resolveStageTables } from './lib/stage.ts';

const orgId = cli.option('--org-id');
if (!orgId) {
  console.error('--org-id is required. Run with --help for usage.');
  process.exit(1);
}
const mode = cli.flag('--revert') ? 'revert' : 'set';
const contract = cli.flag('--contract');
const subscriptionId = cli.option('--subscription-id');
if (contract && mode === 'revert') {
  console.error('Refused: --contract cannot be combined with --revert. Nothing was written.');
  process.exit(1);
}

const tables = resolveStageTables(cli.stage, { BillingTable: '::BillingTableTable' });
assertStageResources(cli.stage, tables);

const awsRegion = awsRegionForStage(cli.stage);
const dynamo = new DynamoDBClient({ region: awsRegion });
const key = { pk: { S: SubscriptionKeys.orgPk(orgId) }, sk: { S: SubscriptionKeys.sk() } };

const { Item } = await dynamo.send(
  new GetItemCommand({ TableName: tables.BillingTable, Key: key, ConsistentRead: true }),
);
const row = Item ? decodeRow<SubscriptionRecord>(Item) : undefined;

console.log(`${cli.execute ? 'EXECUTE' : 'DRY-RUN'} — ${mode} manual billing`);
console.log(`  stage:  ${cli.stage} (${awsRegion})`);
console.log(`  table:  ${tables.BillingTable}`);
console.log(`  org:    ${orgId}`);
console.log(`  status: ${text(row?.subscriptionStatus) ?? '(none)'}`);
console.log(`  billing mode: ${text(row?.billingMode) ?? '(none)'}`);
console.log('');

if (contract) {
  const ready = requireContractConversionInput(subscriptionId, process.env.STRIPE_METER_EVENT_NAME);
  if (!ready.ok) {
    console.error(`Refused: ${ready.refusal} Nothing was written.`);
    process.exit(1);
  }
  // Read into a local and hand it to the client. Nothing below prints it.
  const stripeKey = readStageSecret(cli.stage, 'StripeSecretKey');
  // 8s and no retries, so one call cannot sit for the SDK's default 80s.
  const stripe = new Stripe(stripeKey, { timeout: 8_000, maxNetworkRetries: 0 });
  const result = await runContractConversion({
    execute: cli.execute,
    orgId,
    subscriptionId,
    meterEventName: process.env.STRIPE_METER_EVENT_NAME,
    now: new Date(),
    deps: {
      dynamo,
      billingTableName: tables.BillingTable,
      stripe: {
        subscriptions: { retrieve: (id) => stripe.subscriptions.retrieve(id) },
        customers: { retrieve: (id) => stripe.customers.retrieve(id) },
        billing: { meters: { retrieve: (id) => stripe.billing.meters.retrieve(id) } },
      },
      isResourceMissing: isStripeResourceMissing,
    },
    unlockTenants: () => setOrgTenantsActive(cli.stage, orgId),
  });
  if (!result.ok) {
    if (result.written) {
      const lines = manualBillingExecuteFailure(result.failure, {
        stage: cli.stage,
        orgId,
        rowWritten: true,
        mode,
      });
      if (!lines) throw result.failure;
      for (const line of lines) console.error(line);
      process.exit(1);
    }
    console.error(`Refused: ${result.refusal} Nothing was written.`);
    process.exit(1);
  }
  console.log(`  ${result.update.UpdateExpression}`);
  console.log(`  if ${result.update.ConditionExpression}`);
  console.log('  tenants: set active after the billing row is written');
  console.log('');
  if (!result.executed) {
    console.log('Dry run only — nothing was written. Re-run with --execute to apply.');
    process.exit(0);
  }
  console.log('Done.');
  process.exit(0);
}

const plan = planManualBilling({
  mode,
  contract,
  subscriptionId,
  row: row && { subscriptionStatus: row.subscriptionStatus, billingMode: row.billingMode },
  now: new Date(),
});
if (!plan.ok) {
  console.error(`Refused: ${plan.refusal} Nothing was written.`);
  process.exit(1);
}

const { update, warnings } = plan.value;
console.log(`  ${update.UpdateExpression}`);
console.log(`  if ${update.ConditionExpression}`);
for (const warning of warnings) console.log(`\nWARNING: ${warning}`);
if (plan.value.unlockTenants) {
  console.log('  tenants: set active after the billing row is written');
}
console.log('');

if (!cli.execute) {
  console.log('Dry run only — nothing was written. Re-run with --execute to apply.');
  process.exit(0);
}

let rowWritten = false;
try {
  await runManualBillingUpdate({
    execute: true,
    plan: plan.value,
    write: async () => {
      await dynamo.send(
        new UpdateItemCommand({ TableName: tables.BillingTable, Key: key, ...update }),
      );
      rowWritten = true;
    },
    unlockTenants: () => setOrgTenantsActive(cli.stage, orgId),
  });
} catch (err) {
  const lines = manualBillingExecuteFailure(err, {
    stage: cli.stage,
    orgId,
    rowWritten,
    mode,
  });
  if (!lines) throw err;
  for (const line of lines) console.error(line);
  process.exit(1);
}
console.log('Done.');
