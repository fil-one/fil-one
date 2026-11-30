import {
  ConditionalCheckFailedException,
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { SubscriptionStatus } from '@filone/shared';

import { TRIAL_CHANGE_LOCK_LOST, refuse } from './extend-trial-error.ts';
import { readBilling, readProfile, type BillingRow } from './extend-trial-rows.ts';
import { SubscriptionKeys } from './subscription-store.ts';
import type { ExtendTrialDeps, TrialLimitSnapshot } from './extend-trial.ts';

interface ApplyRequest {
  accountId: string;
  actor: { id: string; email?: string };
  reason: string;
}

export interface TrialApplyPlan {
  before: TrialLimitSnapshot;
  after: TrialLimitSnapshot;
  subscriptionId: string;
  currentTrialEndsAt: string;
  currentStorage?: number;
  currentEgress?: number;
  setTrialEnd: boolean;
  setStorage: boolean;
  setEgress: boolean;
  setStripe: boolean;
}

/**
 * Update Stripe, then the billing row, re-read the org, and only then audit.
 * The re-read is the lock: a deletion that landed during the write, or a row
 * that no longer matches, skips the audit and reports `lock_lost`.
 */
export async function applyTrialChange(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  if (plan.setStripe) await updateStripe(request.accountId, plan, deps);
  await updateBilling(request.accountId, plan, deps);
  await recheckLock(request.accountId, plan, deps);
  await writeAudit(request, plan, deps);
}

async function updateStripe(
  accountId: string,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  // `after.stripeTrialEnd` is already the user-facing instant plus 7 days.
  const trialEnd = Math.floor(Date.parse(plan.after.stripeTrialEnd) / 1000);
  await deps.stripe.subscriptions.update(
    plan.subscriptionId,
    { trial_end: trialEnd, proration_behavior: 'none' },
    { idempotencyKey: `extend-trial-${accountId}-${trialEnd}` },
  );
}

async function updateBilling(
  accountId: string,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  const values: Record<string, AttributeValue> = {
    ':trialing': { S: SubscriptionStatus.Trialing },
    ':currentTrialEndsAt': { S: plan.currentTrialEndsAt },
    ':now': { S: (deps.now?.() ?? new Date()).toISOString() },
  };
  const sets = ['updatedAt = :now'];
  if (plan.setTrialEnd) {
    sets.push('trialEndsAt = :trialEndsAt');
    values[':trialEndsAt'] = { S: plan.after.trialEndsAt };
  }
  addCap(sets, values, {
    changing: plan.setStorage,
    attribute: 'trialStorageLimitBytes',
    placeholder: ':storage',
    bytes: plan.after.trialStorageLimitBytes,
  });
  addCap(sets, values, {
    changing: plan.setEgress,
    attribute: 'trialEgressLimitBytes',
    placeholder: ':egress',
    bytes: plan.after.trialEgressLimitBytes,
  });
  const conditions = [
    'attribute_exists(pk)',
    'attribute_not_exists(deletedAt)',
    'subscriptionStatus = :trialing',
    'trialEndsAt = :currentTrialEndsAt',
  ];
  lockCap(conditions, values, {
    changing: plan.setStorage,
    attribute: 'trialStorageLimitBytes',
    placeholder: ':currentStorage',
    current: plan.currentStorage,
  });
  lockCap(conditions, values, {
    changing: plan.setEgress,
    attribute: 'trialEgressLimitBytes',
    placeholder: ':currentEgress',
    current: plan.currentEgress,
  });

  try {
    await deps.dynamo.send(
      new UpdateItemCommand({
        TableName: deps.billingTableName,
        Key: { pk: { S: SubscriptionKeys.orgPk(accountId) }, sk: { S: SubscriptionKeys.sk() } },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: conditions.join(' AND '),
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (!isConditionalFailure(err)) throw err;
    refuse('lock_lost', TRIAL_CHANGE_LOCK_LOST);
  }
}

function addCap(
  sets: string[],
  values: Record<string, AttributeValue>,
  cap: { changing: boolean; attribute: string; placeholder: string; bytes: number | undefined },
): void {
  if (!cap.changing || cap.bytes === undefined) return;
  sets.push(`${cap.attribute} = ${cap.placeholder}`);
  values[cap.placeholder] = { N: String(cap.bytes) };
}

function lockCap(
  conditions: string[],
  values: Record<string, AttributeValue>,
  cap: { changing: boolean; attribute: string; placeholder: string; current: number | undefined },
): void {
  if (!cap.changing) return;
  if (cap.current === undefined) {
    conditions.push(`attribute_not_exists(${cap.attribute})`);
    return;
  }
  conditions.push(`${cap.attribute} = ${cap.placeholder}`);
  values[cap.placeholder] = { N: String(cap.current) };
}

async function recheckLock(
  accountId: string,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  const profile = await readProfile(accountId, deps);
  const row = await readBilling(accountId, deps);
  if (!profile || profile.deleting || !rowStillMatches(row, plan)) {
    refuse('lock_lost', TRIAL_CHANGE_LOCK_LOST);
  }
}

function rowStillMatches(row: BillingRow | undefined, plan: TrialApplyPlan): boolean {
  if (!row || row.subscriptionStatus !== SubscriptionStatus.Trialing) return false;
  if (row.trialEndsAt !== plan.after.trialEndsAt) return false;
  if (plan.setStorage && row.trialStorageLimitBytes !== plan.after.trialStorageLimitBytes)
    return false;
  if (plan.setEgress && row.trialEgressLimitBytes !== plan.after.trialEgressLimitBytes)
    return false;
  return true;
}

async function writeAudit(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  const createdAt = new Date().toISOString();
  const eventId = crypto.randomUUID();
  await deps.dynamo.send(
    new PutItemCommand({
      TableName: deps.billingTableName,
      Item: marshall(
        {
          pk: SubscriptionKeys.orgPk(request.accountId),
          sk: `TRIAL_CHANGE#${createdAt}#${eventId}`,
          orgId: request.accountId,
          actorId: request.actor.id,
          ...(request.actor.email ? { actorEmail: request.actor.email } : {}),
          reason: request.reason,
          before: plan.before,
          after: plan.after,
          createdAt,
        },
        { removeUndefinedValues: true },
      ),
    }),
  );
}

function isConditionalFailure(err: unknown): boolean {
  return (
    err instanceof ConditionalCheckFailedException ||
    (err instanceof Error && err.name === 'ConditionalCheckFailedException')
  );
}
