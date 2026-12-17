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
// Before that write it reads the org's deletion fence and the subscription from
// Stripe. A deleted org is refused, including on a dry run. The subscription has
// to belong to the billing row's Stripe customer, that customer has to still
// exist, and the subscription has to be trialing, active, past_due, or unpaid,
// with exactly one metered item on the stage usage worker's STRIPE_METER_EVENT_NAME.
// Any other Stripe status is refused. `canceled` is treated as ended. Invoices
// on that subscription are printed in major units, including drafts when the
// subscription is unpaid, and this script never voids, deletes, or marks them
// uncollectible. A missing or blank customer is a refusal. The status stays
// manual, so the account is still never auto-locked and never auto-canceled.
// Grace and cancellation markers are cleared. A dry run prints a fingerprint
// of the snapshot it verified (stage, org, target subscription, and the exact
// stored row). `--execute` requires `--confirmed` with that fingerprint and
// refuses, without writing, when the fresh check does not match, so a row
// another operator converted in between is not overwritten. A row that is
// already `billingMode=contract` on a different subscription is refused unless
// `--replace-subscription` is that stored id. The same subscription does not
// need the flag. On `--execute` the check runs again and the billing row is
// updated in one transaction that also requires the org profile not to be
// deleting. The transaction refuses when the subscription or the row changed.
// Tenants are set active only after that write. `setOrgTenantsActive` reads
// the profile again and does not change tenants when the org is deleting or
// the profile is gone, so a deletion that wins between the write and the
// unlock does not turn tenants back on. On a row that is not manual yet,
// --contract moves it to manual as well. This script does not tag Stripe
// `billing_mode=contract`. A caller that does tags only after the row write.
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
// DRY RUN BY DEFAULT; --execute writes. A dry run still reads the deletion
// fence and Stripe for --contract, and writes nothing. The write is conditioned
// on the status, the Stripe customer, the subscription id, and the billing mode
// the check read. A revert is also conditioned on the contract mark still being
// absent or still the value that was read. A row that changed in between is
// refused.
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
  options: ['--org-id', '--subscription-id', '--confirmed', '--replace-subscription'],
  help: [
    '--org-id <orgId>              Required. The org to move onto manual billing.',
    '--revert                      Move the org off manual billing into the paid grace period.',
    '--contract                    Mark the manual row as a contract after Stripe confirms it.',
    '--subscription-id <sub_...>   Required with --contract. The contract subscription to meter.',
    '--confirmed <fingerprint>     Required with --contract --execute. The fingerprint the dry run printed.',
    '--replace-subscription <sub>  The stored subscription id, when the row is already a contract on a different one.',
    'The meter event name is read from the stage UsageReportingWorker. A STRIPE_METER_EVENT_NAME in the shell must match it.',
  ],
  runbook: 'bin/README.md',
});

import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import type { SubscriptionRecord } from '@filone/backend/src/lib/dynamo-records.ts';
import { isStripeResourceMissing } from '@filone/backend/src/lib/stripe-client.ts';
import { SubscriptionKeys } from '@filone/backend/src/lib/subscription-store.ts';
import Stripe from 'stripe';
import { decodeRow, text } from './lib/dynamo.ts';
import { readLambdaEnv, readStageSecret } from './lib/forge-network.ts';
import {
  manualBillingExecuteFailure,
  describeContractChange,
  describeOpenInvoices,
  formatContractExecuteError,
  formatContractRunFailure,
  formatStageLookupFailure,
  planManualBilling,
  requireContractConversionInput,
  resolveStageMeterEventName,
  runContractConversion,
  runManualBillingUpdate,
} from './lib/manual-billing.ts';
import { setOrgTenantsActive } from './lib/stage-tenant-unlock.ts';
import {
  assertStageResources,
  awsRegionForStage,
  exportStageState,
  findResourceName,
  resolveStageTables,
  type StateResource,
} from './lib/stage.ts';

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
const confirmed = cli.option('--confirmed');
const replaceSubscriptionId = cli.option('--replace-subscription');
if (subscriptionId && !contract) {
  console.error('Refused: --subscription-id is only used with --contract. Nothing was written.');
  process.exit(1);
}
if ((confirmed || replaceSubscriptionId) && !contract) {
  console.error(
    'Refused: --confirmed and --replace-subscription are only used with --contract. Nothing was written.',
  );
  process.exit(1);
}

let resources: StateResource[];
try {
  resources = exportStageState(cli.stage);
} catch (err) {
  console.error(formatStageLookupFailure(err));
  process.exit(1);
}
const tables = resolveStageTables(cli.stage, { BillingTable: '::BillingTableTable' }, resources);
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
  const userInfoTable = findResourceName(
    resources,
    'aws:dynamodb/table:Table',
    '::UserInfoTableTable',
  );
  if (!userInfoTable || !userInfoTable.includes(`filone-${cli.stage}-`)) {
    console.error(
      `No UserInfo table for stage "${cli.stage}" in the exported state. Nothing was written.`,
    );
    process.exit(1);
  }
  const meterEventName = await meterEventNameForStage(cli.stage, resources);
  const ready = requireContractConversionInput(subscriptionId, meterEventName);
  if (!ready.ok) {
    console.error(`Refused: ${ready.refusal} Nothing was written.`);
    process.exit(1);
  }
  console.log(`  meter:  ${meterEventName}`);
  // A throw before the transaction, including the re-check, is "nothing was
  // written". runContractConversion reports unknown only for the
  // TransactWriteItems send. After a successful commit, rowCommitted stays
  // set so a formatting error does not claim nothing was written.
  // setOrgTenantsActive refuses a deleting or missing profile, so the unlock
  // does not turn a deleting org's tenants back on.
  let rowCommitted = false;
  try {
    // Read into a local and hand it to the client. Nothing below prints it.
    const stripeKey = readStageSecret(cli.stage, 'StripeSecretKey');
    // 8s and no retries, so one call cannot sit for the SDK's default 80s.
    // The wrappers are reads. Invoices are listed and never voided, deleted,
    // or marked uncollectible.
    const stripe = new Stripe(stripeKey, { timeout: 8_000, maxNetworkRetries: 0 });
    const result = await runContractConversion({
      execute: cli.execute,
      stage: cli.stage,
      orgId,
      subscriptionId,
      meterEventName,
      confirmedFingerprint: confirmed,
      replaceSubscriptionId,
      now: new Date(),
      deps: {
        dynamo,
        billingTableName: tables.BillingTable,
        userInfoTableName: userInfoTable,
        stripe: {
          subscriptions: { retrieve: (id) => stripe.subscriptions.retrieve(id) },
          customers: { retrieve: (id) => stripe.customers.retrieve(id) },
          billing: { meters: { retrieve: (id) => stripe.billing.meters.retrieve(id) } },
          subscriptionItems: {
            list: (params) => stripe.subscriptionItems.list(params),
          },
          invoices: { list: (params) => stripe.invoices.list(params) },
        },
        isResourceMissing: isStripeResourceMissing,
      },
      unlockTenants: () => setOrgTenantsActive(cli.stage, orgId),
    });
    if (!result.ok) {
      console.error(formatContractRunFailure(result, { stage: cli.stage, orgId }));
      process.exit(1);
    }
    rowCommitted = result.executed;
    for (const line of describeContractChange(result)) console.log(line);
    for (const line of describeOpenInvoices(result.openInvoices)) console.log(line);
    console.log(
      '  tenants: set active after the billing row is written, unless the org is deleting',
    );
    console.log('  Stripe is not tagged and no invoice is changed.');
    console.log('');
    if (!result.executed) {
      console.log(`  confirm: ${result.fingerprint}`);
      console.log(
        `Dry run only — nothing was written. Re-run with --execute --confirmed ${result.fingerprint} to apply.`,
      );
      process.exit(0);
    }
    console.log('Done.');
    process.exit(0);
  } catch (err) {
    console.error(formatContractExecuteError(err, rowCommitted));
    process.exit(1);
  }
}

const plan = planManualBilling({
  mode,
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

/**
 * The meter event deployed on the stage's usage worker.
 *
 * A shell value is accepted only when it is the same name. The check uses
 * the deployed name either way.
 */
async function meterEventNameForStage(stage: string, resources: StateResource[]): Promise<string> {
  const functionName = findResourceName(
    resources,
    'aws:lambda/function:Function',
    '::UsageReportingWorkerFunction',
  );
  if (!functionName || !functionName.includes(`filone-${stage}-`)) {
    console.error(
      `No UsageReportingWorker for stage "${stage}" in the exported state. Nothing was written.`,
    );
    process.exit(1);
  }
  let env: Awaited<ReturnType<typeof readLambdaEnv>>;
  try {
    env = await readLambdaEnv(
      new LambdaClient({ region: awsRegionForStage(stage) }),
      functionName,
      ['STRIPE_METER_EVENT_NAME'],
    );
  } catch (err) {
    console.error(formatStageLookupFailure(err));
    process.exit(1);
  }
  const resolved = resolveStageMeterEventName(
    env.STRIPE_METER_EVENT_NAME,
    process.env.STRIPE_METER_EVENT_NAME,
  );
  if (!resolved.ok) {
    console.error(`Refused: ${resolved.refusal} Nothing was written.`);
    process.exit(1);
  }
  return resolved.meterEventName;
}
