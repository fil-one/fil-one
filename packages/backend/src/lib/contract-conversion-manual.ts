// Sets the billing row to manual without marking it a contract.
//
// An unmarked manual row stays out of the contract usage scan. The contract
// mark and the new subscription id are a later write, commitContractBillingRow,
// after the new subscription has been read back. This write does not call
// Stripe and does not set billingMode.

import { TransactWriteItemsCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { SubscriptionStatus } from '@filone/shared';

import {
  ContractBillingWriteUnknown,
  buildContractProfileNotDeletingCheck,
} from './contract-conversion-commit.ts';
import {
  ContractRowWriteRefusal,
  ContractSubscriptionRefusal,
  billingKey,
  type ContractBillingRowUpdate,
  type ContractSubscriptionDeps,
} from './contract-conversion.ts';

export interface ManualOnlySnapshot {
  storedStripeCustomerId: string;
  subscriptionStatus?: string;
  seenSubscriptionId?: string;
  billingMode?: string;
}

/** The update that makes the row manual and leaves billingMode and subscriptionId alone. */
export function buildManualOnlyBillingRowUpdate(
  earlier: ManualOnlySnapshot,
  now: Date,
): ContractBillingRowUpdate {
  const settingStatus = earlier.subscriptionStatus !== SubscriptionStatus.Manual;
  const values: Record<string, AttributeValue> = {
    ':now': { S: now.toISOString() },
    ':stripeCustomerId': { S: earlier.storedStripeCustomerId },
  };
  if (settingStatus) values[':to'] = { S: SubscriptionStatus.Manual };
  const statusSet = settingStatus ? 'subscriptionStatus = :to, ' : '';
  const statusCondition = equalsOrAbsent(
    'subscriptionStatus',
    earlier.subscriptionStatus,
    ':from',
    values,
  );
  const seenSubscription = equalsOrAbsent(
    'subscriptionId',
    earlier.seenSubscriptionId,
    ':seenSubscriptionId',
    values,
  );
  const seenBillingMode = equalsOrAbsent(
    'billingMode',
    earlier.billingMode,
    ':seenBillingMode',
    values,
  );
  return {
    UpdateExpression: `SET ${statusSet}updatedAt = :now REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt`,
    ConditionExpression:
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND ' +
      `${statusCondition} AND stripeCustomerId = :stripeCustomerId AND ` +
      `${seenSubscription} AND ${seenBillingMode}`,
    ExpressionAttributeValues: values,
  };
}

export async function commitManualOnlyBillingRow(
  orgId: string,
  earlier: ManualOnlySnapshot,
  deps: Pick<ContractSubscriptionDeps, 'dynamo' | 'billingTableName' | 'userInfoTableName'> & {
    now: Date;
  },
): Promise<
  | { ok: true }
  | {
      ok: false;
      reason:
        | (typeof ContractRowWriteRefusal)[keyof typeof ContractRowWriteRefusal]
        | typeof ContractSubscriptionRefusal.OrgDeleting;
    }
> {
  try {
    await deps.dynamo.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          buildContractProfileNotDeletingCheck(deps.userInfoTableName, orgId),
          {
            Update: {
              TableName: deps.billingTableName,
              Key: billingKey(orgId),
              ...buildManualOnlyBillingRowUpdate(earlier, deps.now),
            },
          },
        ],
      }),
    );
  } catch (error) {
    const reason = refusalForManualWrite(error);
    if (reason) return { ok: false, reason };
    throw new ContractBillingWriteUnknown(error);
  }
  return { ok: true };
}

function refusalForManualWrite(
  error: unknown,
):
  | typeof ContractRowWriteRefusal.ConcurrentChange
  | typeof ContractRowWriteRefusal.TransactionConflict
  | typeof ContractRowWriteRefusal.TransactionCanceled
  | typeof ContractSubscriptionRefusal.OrgDeleting
  | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('name' in error) || error.name !== 'TransactionCanceledException') return undefined;
  const reasons =
    (error as { CancellationReasons?: Array<{ Code?: string } | undefined> }).CancellationReasons ??
    [];
  if (reasons.some((reason) => reason?.Code === 'TransactionConflict')) {
    return ContractRowWriteRefusal.TransactionConflict;
  }
  const [profile, billing] = reasons;
  if (profile?.Code === 'ConditionalCheckFailed') return ContractSubscriptionRefusal.OrgDeleting;
  if (billing?.Code === 'ConditionalCheckFailed') return ContractRowWriteRefusal.ConcurrentChange;
  return ContractRowWriteRefusal.TransactionCanceled;
}

function equalsOrAbsent(
  attribute: string,
  value: string | undefined,
  placeholder: string,
  values: Record<string, AttributeValue>,
): string {
  if (value === undefined) return `attribute_not_exists(${attribute})`;
  values[placeholder] = { S: value };
  return `${attribute} = ${placeholder}`;
}
