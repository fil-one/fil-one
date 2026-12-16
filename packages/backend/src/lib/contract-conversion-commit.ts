// The billing-row write that stores billingMode and the contract subscription
// together. A conversion sets status to manual first, without those fields,
// in contract-conversion-manual.ts. This write is the one that makes the row
// a contract. Tag Stripe only after it returns ok.
//
// It re-runs the ownership check, refuses when that check is not the one the
// caller already accepted, then sends one transaction. Item 0 checks that the
// org profile is not deleting. Item 1 updates the billing row only when it
// still matches the caller's snapshot. The transaction does not call Stripe.
// Tag `billing_mode=contract` only after it returns ok.

import {
  TransactWriteItemsCommand,
  type AttributeValue,
  type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';

import {
  ContractRowWriteRefusal,
  ContractSubscriptionRefusal,
  billingKey,
  isSameVerifiedContractSubscription,
  profileKey,
  verifyContractSubscription,
  type ContractBillingRowUpdate,
  type ContractCommitResult,
  type ContractSubscriptionDeps,
  type VerifiedContractSubscription,
  type VerifyContractSubscriptionInput,
} from './contract-conversion.ts';

/**
 * The `TransactWriteItems` call was sent and did not come back as a refusal.
 *
 * The row might or might not have changed. A throw from the re-check, before
 * this send, is not this error.
 */
export class ContractBillingWriteUnknown extends Error {
  constructor(cause: unknown) {
    super('The billing write outcome is unknown.', { cause });
    this.name = 'ContractBillingWriteUnknown';
  }
}

/**
 * The fields the contract write conditions on and stores.
 *
 * `orgId` is not one of them: the caller already knows which row it is writing.
 * Optional strings are the exact stored attributes. Absent means the attribute
 * was absent. A blank or padded string is present.
 */
export interface ContractRowWriteInput {
  /** The subscription id the check accepted. The write stores this id. */
  subscriptionId: string;
  /** Exact `stripeCustomerId` attribute from the check the preview showed. */
  storedStripeCustomerId: string;
  /** Exact status attribute. Absent when the row had no such attribute. */
  subscriptionStatus?: string;
  /** Exact subscription id attribute. Absent when the row had no such attribute. */
  seenSubscriptionId?: string;
  /** Exact billing mode attribute. Absent when the row had no such attribute. */
  billingMode?: string;
}

/**
 * The update that marks the row as a contract.
 *
 * Status becomes `manual` when it is not already exactly `manual`. The
 * condition names the exact status, customer, subscription id, and billing
 * mode from the check the preview showed.
 */
/**
 * Written on the billing row so the #1810 daily check can find the term.
 * This conversion does not send the renewal notice or the decision-26 reminder.
 */
export interface ContractRenewalFields {
  termEndAt: string;
  renewalNoticeAt: string;
  termYears: 1 | 2 | 3;
  autoRenew: boolean;
}

export function buildContractBillingRowUpdate(
  verified: ContractRowWriteInput,
  now: Date,
  renewal?: ContractRenewalFields,
): ContractBillingRowUpdate {
  const settingStatus = verified.subscriptionStatus !== SubscriptionStatus.Manual;
  const values: Record<string, AttributeValue> = {
    ':billingMode': { S: BillingMode.Contract },
    ':subscriptionId': { S: verified.subscriptionId },
    ':now': { S: now.toISOString() },
    ':stripeCustomerId': { S: verified.storedStripeCustomerId },
  };
  if (settingStatus) values[':to'] = { S: SubscriptionStatus.Manual };
  const renewalSet = renewal
    ? ', termEndAt = :termEndAt, renewalNoticeAt = :renewalNoticeAt, termYears = :termYears, autoRenew = :autoRenew'
    : '';
  if (renewal) {
    values[':termEndAt'] = { S: renewal.termEndAt };
    values[':renewalNoticeAt'] = { S: renewal.renewalNoticeAt };
    values[':termYears'] = { N: String(renewal.termYears) };
    values[':autoRenew'] = { BOOL: renewal.autoRenew };
  }
  const statusSet = settingStatus ? 'subscriptionStatus = :to, ' : '';
  const statusCondition = equalsOrAbsent(
    'subscriptionStatus',
    verified.subscriptionStatus,
    ':from',
    values,
  );
  const seenSubscription = equalsOrAbsent(
    'subscriptionId',
    verified.seenSubscriptionId,
    ':seenSubscriptionId',
    values,
  );
  const seenBillingMode = equalsOrAbsent(
    'billingMode',
    verified.billingMode,
    ':seenBillingMode',
    values,
  );
  return {
    UpdateExpression:
      `SET ${statusSet}billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now${renewalSet} ` +
      'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
    ConditionExpression:
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND ' +
      `${statusCondition} AND stripeCustomerId = :stripeCustomerId AND ` +
      `${seenSubscription} AND ${seenBillingMode}`,
    ExpressionAttributeValues: values,
  };
}

/**
 * Re-checks the subscription and writes it onto the billing row.
 *
 * The only write. There is no exported update that accepts a hand-built
 * "verified" object and skips this check. The transaction conditions on
 * `earlier`, the snapshot the caller already accepted, not on the re-check.
 */
export async function commitContractBillingRow(
  earlier: VerifiedContractSubscription,
  input: VerifyContractSubscriptionInput,
  deps: ContractSubscriptionDeps & { now: Date },
  renewal?: ContractRenewalFields,
): Promise<ContractCommitResult> {
  if (earlier.orgId !== input.orgId || earlier.subscriptionId !== input.subscriptionId.trim()) {
    return { ok: false, reason: ContractRowWriteRefusal.SubscriptionChanged };
  }
  const again = await verifyContractSubscription(input, deps);
  if (!again.ok) return again;
  if (!isSameVerifiedContractSubscription(earlier, again)) {
    return { ok: false, reason: ContractRowWriteRefusal.SubscriptionChanged };
  }
  const written = await transactContractBillingRow(earlier, deps, renewal);
  if (!written.ok) return written;
  return { ok: true, openInvoices: again.openInvoices };
}

async function transactContractBillingRow(
  earlier: VerifiedContractSubscription,
  deps: ContractSubscriptionDeps & { now: Date },
  renewal?: ContractRenewalFields,
): Promise<
  { ok: true } | { ok: false; reason: ContractSubscriptionRefusal | ContractRowWriteRefusal }
> {
  try {
    await deps.dynamo.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          buildContractProfileNotDeletingCheck(deps.userInfoTableName, earlier.orgId),
          {
            Update: {
              TableName: deps.billingTableName,
              Key: billingKey(earlier.orgId),
              ...buildContractBillingRowUpdate(earlier, deps.now, renewal),
            },
          },
        ],
      }),
    );
  } catch (error) {
    const canceled = canceledTransaction(error);
    if (canceled) {
      const reason = refusalForCanceledTransaction(canceled);
      if (reason) return { ok: false, reason };
    }
    // Only a throw from the send is an unknown outcome. A throw from the
    // re-check above never reaches this catch, so the caller can still say
    // the row was not written.
    throw new ContractBillingWriteUnknown(error);
  }
  return { ok: true };
}

/**
 * Item 0, so CancellationReasons[0] is this fence.
 *
 * Same condition as `orgNotDeletingCheckIn`: `deleting` is the boolean
 * account deletion sets on `ORG#{orgId}` / `PROFILE` and never clears. A
 * missing profile fails `attribute_exists(pk)`. This file does not import
 * that guard: the profile module builds an SST DynamoDB client at import.
 */
export function buildContractProfileNotDeletingCheck(
  tableName: string,
  orgId: string,
): TransactWriteItem {
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: profileKey(orgId),
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deleting)',
    },
  };
}

/**
 * A canceled transaction, matched by `name`.
 *
 * `instanceof TransactionCanceledException` misses a plain object and an
 * error from a second copy of the SDK. The name is what the service sets.
 */
function canceledTransaction(error: unknown): CanceledTransaction | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('name' in error) || error.name !== 'TransactionCanceledException') return undefined;
  // `name` is the SDK's TransactionCanceledException. A second copy of the
  // SDK, or a plain object with that name, is the same cancellation.
  return error as CanceledTransaction;
}

interface CanceledTransaction {
  CancellationReasons?: Array<{ Code?: string } | undefined>;
}

function refusalForCanceledTransaction(
  error: CanceledTransaction,
): ContractSubscriptionRefusal | ContractRowWriteRefusal | undefined {
  const reasons = error.CancellationReasons ?? [];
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
