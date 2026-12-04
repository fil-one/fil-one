import {
  TransactionCanceledException,
  TransactWriteItemsCommand,
  type AttributeValue,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { SubscriptionStatus } from '@filone/shared';

import { TRIAL_CHANGE_LOCK_LOST, refuse } from './extend-trial-error.ts';
import { PROFILE_SK, SUBSCRIPTION_SK, orgPk } from './extend-trial-rows.ts';
import type { ExtendTrialDeps, TrialLimitSnapshot } from './extend-trial.ts';

interface ApplyRequest {
  accountId: string;
  actor: { id: string; email?: string };
  reason: string;
  requestId: string;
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
  clearStorage: boolean;
  clearEgress: boolean;
  setStripe: boolean;
  /** Unix seconds to send as Stripe `trial_end` when `setStripe` is set. */
  stripeTrialEndUnix: number;
}

/**
 * Update Stripe when the trial end moves forward, then commit the billing row
 * and the audit row in one transaction. The transaction also requires the
 * profile to still exist and not be deleting. A failed condition rolls the
 * billing write and the audit back together.
 */
export async function applyTrialChange(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  if (plan.setStripe) await updateStripe(request, plan, deps);
  try {
    await deps.dynamo.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          profileStillPresent(request.accountId, deps),
          billingWrite(request, plan, deps),
          auditWrite(request, plan, deps),
        ],
      }),
    );
  } catch (err) {
    if (!isLockLost(err)) throw err;
    if (plan.setStripe) logUncommittedStripeWrite(request, plan);
    refuse('lock_lost', TRIAL_CHANGE_LOCK_LOST);
  }
}

async function updateStripe(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): Promise<void> {
  const trialEnd = plan.stripeTrialEndUnix;
  const updated = await deps.stripe.subscriptions.update(
    plan.subscriptionId,
    { trial_end: trialEnd, proration_behavior: 'none' },
    { idempotencyKey: `extend-trial-${request.requestId}` },
  );
  if (updated.trial_end !== trialEnd) {
    console.error('[extend-trial] Stripe returned a different trial_end', {
      accountId: request.accountId,
      requestId: request.requestId,
      subscriptionId: plan.subscriptionId,
      requested: trialEnd,
      returned: updated.trial_end ?? null,
    });
    refuse('stripe_mismatch', 'Stripe returned a trial_end other than the one requested.');
  }
}

function profileStillPresent(accountId: string, deps: ExtendTrialDeps): TransactWriteItem {
  return {
    ConditionCheck: {
      TableName: deps.userInfoTableName,
      Key: { pk: { S: orgPk(accountId) }, sk: { S: PROFILE_SK } },
      // `deleting` is absent until a deletion starts, so a present false value
      // is not how the profile records "not deleting".
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deleting)',
    },
  };
}

function billingWrite(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): TransactWriteItem {
  const values: Record<string, AttributeValue> = {
    ':trialing': { S: SubscriptionStatus.Trialing },
    ':subscriptionId': { S: plan.subscriptionId },
    ':currentTrialEndsAt': { S: plan.currentTrialEndsAt },
    ':now': { S: (deps.now?.() ?? new Date()).toISOString() },
  };
  const sets = ['updatedAt = :now'];
  const removes: string[] = [];
  if (plan.setTrialEnd) {
    sets.push('trialEndsAt = :trialEndsAt');
    values[':trialEndsAt'] = { S: plan.after.trialEndsAt };
  }
  writeCap(sets, removes, values, {
    set: plan.setStorage,
    clear: plan.clearStorage,
    attribute: 'trialStorageLimitBytes',
    placeholder: ':storage',
    next: plan.after.trialStorageLimitBytes,
    current: plan.currentStorage,
  });
  writeCap(sets, removes, values, {
    set: plan.setEgress,
    clear: plan.clearEgress,
    attribute: 'trialEgressLimitBytes',
    placeholder: ':egress',
    next: plan.after.trialEgressLimitBytes,
    current: plan.currentEgress,
  });
  const conditions = [
    'attribute_exists(pk)',
    'attribute_not_exists(deletedAt)',
    'subscriptionStatus = :trialing',
    'subscriptionId = :subscriptionId',
    'trialEndsAt = :currentTrialEndsAt',
  ];
  lockCap(conditions, values, {
    changing: plan.setStorage || plan.clearStorage,
    attribute: 'trialStorageLimitBytes',
    placeholder: ':currentStorage',
    current: plan.currentStorage,
  });
  lockCap(conditions, values, {
    changing: plan.setEgress || plan.clearEgress,
    attribute: 'trialEgressLimitBytes',
    placeholder: ':currentEgress',
    current: plan.currentEgress,
  });
  const update = `SET ${sets.join(', ')}${removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''}`;
  return {
    Update: {
      TableName: deps.billingTableName,
      Key: { pk: { S: orgPk(request.accountId) }, sk: { S: SUBSCRIPTION_SK } },
      UpdateExpression: update,
      ConditionExpression: conditions.join(' AND '),
      ExpressionAttributeValues: values,
    },
  };
}

function writeCap(
  sets: string[],
  removes: string[],
  values: Record<string, AttributeValue>,
  cap: {
    set: boolean;
    clear: boolean;
    attribute: string;
    placeholder: string;
    next: number | undefined;
    current: number | undefined;
  },
): void {
  if (cap.clear) {
    removes.push(cap.attribute);
    return;
  }
  if (!cap.set || cap.next === undefined) return;
  sets.push(`${cap.attribute} = ${cap.placeholder}`);
  values[cap.placeholder] = { N: String(cap.next) };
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

function auditWrite(
  request: ApplyRequest,
  plan: TrialApplyPlan,
  deps: ExtendTrialDeps,
): TransactWriteItem {
  const createdAt = (deps.now?.() ?? new Date()).toISOString();
  return {
    Put: {
      TableName: deps.billingTableName,
      Item: marshall(
        {
          pk: orgPk(request.accountId),
          sk: `TRIAL_CHANGE#${createdAt}#${request.requestId}`,
          orgId: request.accountId,
          requestId: request.requestId,
          actorId: request.actor.id,
          ...(request.actor.email ? { actorEmail: request.actor.email } : {}),
          reason: request.reason,
          before: plan.before,
          after: plan.after,
          createdAt,
        },
        { removeUndefinedValues: true },
      ),
      ConditionExpression: 'attribute_not_exists(sk)',
    },
  };
}

function logUncommittedStripeWrite(request: ApplyRequest, plan: TrialApplyPlan): void {
  console.error('[extend-trial] billing transaction failed after Stripe was updated', {
    accountId: request.accountId,
    requestId: request.requestId,
    subscriptionId: plan.subscriptionId,
  });
}

function isLockLost(err: unknown): boolean {
  return (
    err instanceof TransactionCanceledException &&
    (err.CancellationReasons ?? []).some((reason) => reason.Code === 'ConditionalCheckFailed')
  );
}
