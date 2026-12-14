// The billing-row write that moves an org onto manual billing, or back off it,
// decided from the row the script read. The runner is ../set-manual-billing.ts.

import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { BillingMode, PAID_GRACE_DAYS, SubscriptionStatus } from '@filone/shared';
import type { SubscriptionRecord } from '@filone/backend/src/lib/dynamo-records.ts';

export type ManualBillingMode = 'set' | 'revert';

export interface ManualBillingPlan {
  update: {
    UpdateExpression: string;
    ConditionExpression: string;
    ExpressionAttributeValues: Record<string, AttributeValue>;
  };
  /** What the operator has to do by hand after the write. */
  warnings: string[];
}

/** The plan, or why there is none. */
export type Result<T> = { ok: true; value: T } | { ok: false; refusal: string };

const DAY_MS = 24 * 60 * 60 * 1000;

// Statuses that may have write-locked or disabled the org's tenants.
const LOCKING_STATUSES: ReadonlySet<string> = new Set([
  SubscriptionStatus.GracePeriod,
  SubscriptionStatus.Canceled,
]);

/**
 * The write for `mode`, conditioned on the status the script read, so a Stripe
 * event or a live request that changed the row in between refuses it.
 *
 * Reverting starts the paid grace period a lapsed subscription gets: the
 * enforcer then write-locks the tenants and disables them when it ends, and the
 * customer can pay by card to keep the account in the meantime. A row marked
 * `billingMode=contract` is refused, so a contract is never moved into grace.
 */
export function planManualBilling({
  mode,
  row,
  now,
  contract = false,
}: {
  mode: ManualBillingMode;
  row: Pick<SubscriptionRecord, 'subscriptionStatus' | 'billingMode'> | undefined;
  now: Date;
  /**
   * Mark the row as a contract. The status stays, or becomes, `manual`, so
   * the account is still never auto-locked and never auto-canceled.
   */
  contract?: boolean;
}): Result<ManualBillingPlan> {
  if (!row) return { ok: false, refusal: 'The org has no billing row.' };
  if (mode === 'revert') return planRevert(row, now, contract);
  const from = row.subscriptionStatus;
  const expected = expectedStatus(from);

  // Already manual: the contract flag is the only change. Status stays manual.
  if (contract && from === SubscriptionStatus.Manual) {
    return {
      ok: true,
      value: {
        update: {
          UpdateExpression: 'SET billingMode = :billingMode, updatedAt = :now',
          ConditionExpression: expected.condition,
          ExpressionAttributeValues: {
            ':billingMode': { S: BillingMode.Contract },
            ...expected.values,
            ':now': { S: now.toISOString() },
          },
        },
        warnings: [],
      },
    };
  }

  if (from === SubscriptionStatus.Manual) {
    return { ok: false, refusal: 'The org is already billed manually.' };
  }

  const billingModeSet = contract ? ', billingMode = :billingMode' : '';
  return {
    ok: true,
    value: {
      update: {
        UpdateExpression:
          `SET subscriptionStatus = :to${billingModeSet}, updatedAt = :now ` +
          'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt' +
          (contract ? '' : ', billingMode'),
        ConditionExpression: expected.condition,
        ExpressionAttributeValues: {
          ':to': { S: SubscriptionStatus.Manual },
          ...(contract ? { ':billingMode': { S: BillingMode.Contract } } : {}),
          ...expected.values,
          ':now': { S: now.toISOString() },
        },
      },
      warnings:
        from && LOCKING_STATUSES.has(from)
          ? [
              `The org was ${from}, so its tenants may be write-locked or disabled. ` +
                'This script does not unlock them.',
            ]
          : [],
    },
  };
}

function planRevert(
  row: Pick<SubscriptionRecord, 'subscriptionStatus' | 'billingMode'>,
  now: Date,
  contract: boolean,
): Result<ManualBillingPlan> {
  if (row.billingMode === BillingMode.Contract) {
    return {
      ok: false,
      refusal:
        'Cannot revert a contract into the grace period. The row stays billed manually until a person changes it.',
    };
  }
  if (contract) {
    return { ok: false, refusal: 'Cannot mark a contract while reverting manual billing.' };
  }
  const from = row.subscriptionStatus;
  if (from !== SubscriptionStatus.Manual) {
    return {
      ok: false,
      refusal: `The org is not billed manually (it is ${from ?? 'without a status'}).`,
    };
  }
  const expected = expectedStatus(from);
  return {
    ok: true,
    value: {
      update: {
        UpdateExpression:
          'SET subscriptionStatus = :to, canceledAt = :now, gracePeriodEndsAt = :grace, updatedAt = :now REMOVE billingMode',
        ConditionExpression: expected.condition,
        ExpressionAttributeValues: {
          ':to': { S: SubscriptionStatus.GracePeriod },
          ...expected.values,
          ':now': { S: now.toISOString() },
          ':grace': { S: new Date(now.getTime() + PAID_GRACE_DAYS * DAY_MS).toISOString() },
        },
      },
      warnings: [],
    },
  };
}

function expectedStatus(from: string | undefined): {
  condition: string;
  values: Record<string, AttributeValue>;
} {
  // attribute_exists(pk) keeps the write from creating a row deleted since the
  // read, and attribute_not_exists(deletedAt) from changing one that account
  // teardown has scrubbed, the fence the runtime writers apply.
  const fence = 'attribute_exists(pk) AND attribute_not_exists(deletedAt)';
  return from
    ? { condition: `${fence} AND subscriptionStatus = :from`, values: { ':from': { S: from } } }
    : { condition: `${fence} AND attribute_not_exists(subscriptionStatus)`, values: {} };
}
