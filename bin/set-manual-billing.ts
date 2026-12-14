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
// The status stays manual, so the account is still never auto-locked and never
// auto-canceled. Grace and cancellation markers are cleared. On `--execute` the
// org's tenants are set active, so a lock left from a trial or a grace period
// does not keep the customer out. On a row that is not manual yet, --contract
// moves it to manual as well.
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
// DRY RUN BY DEFAULT; --execute writes. The write is conditioned on the status
// the run read and, for a revert, on the contract mark still being absent or
// still the value that was read. A row that changed in between is refused.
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
    '--contract                    Mark the manual row as a contract. Status stays manual.',
    '--subscription-id <sub_...>   Required with --contract. The contract subscription to meter.',
  ],
  runbook: 'bin/README.md',
});

import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import type { SubscriptionRecord } from '@filone/backend/src/lib/dynamo-records.ts';
import { SubscriptionKeys } from '@filone/backend/src/lib/subscription-store.ts';
import { decodeRow, text } from './lib/dynamo.ts';
import { planManualBilling, runManualBillingUpdate } from './lib/manual-billing.ts';
import { ContractTenantUnlockError, setOrgTenantsActive } from './lib/stage-tenant-unlock.ts';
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

try {
  await runManualBillingUpdate({
    execute: true,
    plan: plan.value,
    write: async () => {
      await dynamo.send(
        new UpdateItemCommand({ TableName: tables.BillingTable, Key: key, ...update }),
      );
    },
    unlockTenants: () => setOrgTenantsActive(cli.stage, orgId),
  });
} catch (err) {
  if (err instanceof ConditionalCheckFailedException) {
    const changed =
      mode === 'revert'
        ? 'Refused: the billing row changed since it was read. A contract mark may have been added, or account teardown may have scrubbed it. Nothing was written.'
        : 'Refused: the row changed since it was read, or account teardown has scrubbed it. Nothing was written.';
    console.error(changed);
    process.exit(1);
  }
  if (err instanceof ContractTenantUnlockError) {
    console.error(err.message);
    console.error(
      'The billing row was updated. Re-run ./bin/unlock-tenants.ts --stage <stage> --org-id <orgId> --execute.',
    );
    process.exit(1);
  }
  throw err;
}
console.log('Done.');
