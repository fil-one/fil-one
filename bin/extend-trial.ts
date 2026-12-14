#!/usr/bin/env node

// Usage: ./bin/extend-trial.ts --stage <name> --org-id <orgId> --reason <text>
//          --actor <id> (--days <n> | --trial-end <iso>) [--actor-email <email>] [--execute]
//
// Extends one trialing org's user-facing trial end. That date is what the
// billing row stores as trialEndsAt. Stripe's trial_end is the same instant
// plus 7 days of grace, with no proration. The script sets Stripe's date; the
// Stripe webhook then updates trialEndsAt, a few seconds later.
//
// The previous script reset a non-production account: it recreated a canceled
// Stripe subscription and unlocked Aurora and FTH. That reset is gone.
// Unlocking tenants is bin/unlock-tenants.ts. This script only moves a
// trialing org's trial end forward, and it is safe to run in production.
//
// Dry run by default; --execute writes. The run prints the before and after
// dates either way. It refuses an org that is not trialing, is canceled, is
// being deleted, or is billed manually, and it refuses a shorter trial or one
// ending more than 90 days from now.
//
// Table names come from `sst state export --stage`. The Stripe secret is read
// for the call and never printed. AWS calls use your ambient credentials.

import { parseCli } from './lib/args.ts';

const cli = parseCli({
  script: './bin/extend-trial.ts',
  options: ['--org-id', '--reason', '--days', '--trial-end', '--actor', '--actor-email'],
  help: [
    '--org-id <orgId>       Required. The org whose trial to extend.',
    '--reason <text>        Required. Recorded on the audit entry.',
    '--actor <id>           Required. Who is making the change.',
    '--actor-email <email>  Optional. Stored beside the actor id.',
    '--days <n>             Extend the current user-facing trial end by n days.',
    '--trial-end <iso>      Set the user-facing trial end. Must include a time zone.',
    'Pass --days or --trial-end, not both. Stripe trial_end is that date plus 7 days.',
  ],
  runbook: 'bin/README.md',
});

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { extendTrial } from '@filone/backend/src/lib/extend-trial.ts';
import Stripe from 'stripe';

import { buildExtendTrialRequest, formatTrialChangeReport } from './lib/extend-trial-cli.ts';
import { readStageSecret } from './lib/forge-network.ts';
import { assertStageResources, awsRegionForStage, resolveStageTables } from './lib/stage.ts';

const built = buildExtendTrialRequest({
  orgId: cli.option('--org-id'),
  reason: cli.option('--reason'),
  days: cli.option('--days'),
  trialEnd: cli.option('--trial-end'),
  actor: cli.option('--actor'),
  actorEmail: cli.option('--actor-email'),
  execute: cli.execute,
});
if (!built.ok) {
  console.error(`Refused: ${built.refusal}`);
  process.exit(1);
}

const tables = resolveStageTables(cli.stage, {
  BillingTable: '::BillingTableTable',
  UserInfoTable: '::UserInfoTableTable',
});
assertStageResources(cli.stage, tables);

// Read into a local and hand it to the client. Nothing below prints it.
const stripeKey = readStageSecret(cli.stage, 'StripeSecretKey');
// 8s and no retries, the same bound as the trial-change Lambda, so one call
// cannot sit for the SDK's default 80s.
const stripe = new Stripe(stripeKey, { timeout: 8_000, maxNetworkRetries: 0 });

const result = await extendTrial(
  { ...built.request, requestId: crypto.randomUUID() },
  {
    stripe: {
      subscriptions: {
        retrieve: (id) => stripe.subscriptions.retrieve(id),
        update: (id, params, options) => stripe.subscriptions.update(id, params, options),
      },
    },
    dynamo: new DynamoDBClient({ region: awsRegionForStage(cli.stage) }),
    billingTableName: tables.BillingTable,
    userInfoTableName: tables.UserInfoTable,
  },
);
if (!result.ok) {
  console.error(`Refused: ${result.message}`);
  process.exit(1);
}
console.log(
  formatTrialChangeReport({
    stage: cli.stage,
    accountId: built.request.accountId,
    reason: built.request.reason,
    execute: cli.execute,
    result,
  }),
);
if (!cli.execute) {
  console.log('Dry run only — nothing was written. Re-run with --execute to apply.');
}
