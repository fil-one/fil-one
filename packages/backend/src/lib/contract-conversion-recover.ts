// A checkpoint can be lost after the billing row changed.
//
// The manual write and the contract write are idempotent when the row is
// already the state that write would have produced. Anything else stays a
// refusal.

import { GetItemCommand } from '@aws-sdk/client-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';

import { billingKey } from './contract-conversion.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

export async function manualRowAlreadyWritten(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<boolean> {
  const row = await readBilling(record.orgId, deps);
  if (!row) return false;
  const snapshot = record.material.snapshot;
  return (
    row.subscriptionStatus === SubscriptionStatus.Manual &&
    row.stripeCustomerId === snapshot.storedStripeCustomerId &&
    sameOptional(row.subscriptionId, snapshot.seenSubscriptionId) &&
    sameOptional(row.billingMode, snapshot.billingMode)
  );
}

export async function contractRowAlreadyWritten(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<boolean> {
  const subscriptionId = record.stripeSubscriptionId;
  if (!subscriptionId) return false;
  const row = await readBilling(record.orgId, deps);
  if (!row) return false;
  return (
    row.subscriptionStatus === SubscriptionStatus.Manual &&
    row.billingMode === BillingMode.Contract &&
    row.subscriptionId === subscriptionId &&
    row.stripeCustomerId === record.material.snapshot.storedStripeCustomerId &&
    row.termEndAt === record.material.charges.termEndAt &&
    row.renewalNoticeAt === record.material.charges.renewalNoticeAt &&
    row.termYears === record.material.charges.termYears &&
    row.autoRenew === record.material.terms.autoRenew
  );
}

function sameOptional(actual: string | undefined, expected: string | null): boolean {
  if (expected === null) return actual === undefined;
  return actual === expected;
}

export async function readBilling(
  orgId: string,
  deps: ContractConversionDeps,
): Promise<
  | {
      stripeCustomerId?: string;
      subscriptionStatus?: string;
      subscriptionId?: string;
      billingMode?: string;
      termEndAt?: string;
      renewalNoticeAt?: string;
      termYears?: number;
      autoRenew?: boolean;
    }
  | undefined
> {
  const response = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.billingTableName,
      Key: billingKey(orgId),
      ConsistentRead: true,
    }),
  );
  const item = response.Item;
  if (!item) return undefined;
  return {
    ...(item.stripeCustomerId?.S !== undefined
      ? { stripeCustomerId: item.stripeCustomerId.S }
      : {}),
    ...(item.subscriptionStatus?.S !== undefined
      ? { subscriptionStatus: item.subscriptionStatus.S }
      : {}),
    ...(item.subscriptionId?.S !== undefined ? { subscriptionId: item.subscriptionId.S } : {}),
    ...(item.billingMode?.S !== undefined ? { billingMode: item.billingMode.S } : {}),
    ...(item.termEndAt?.S !== undefined ? { termEndAt: item.termEndAt.S } : {}),
    ...(item.renewalNoticeAt?.S !== undefined ? { renewalNoticeAt: item.renewalNoticeAt.S } : {}),
    ...(item.termYears?.N !== undefined ? { termYears: Number(item.termYears.N) } : {}),
    ...(item.autoRenew?.BOOL !== undefined ? { autoRenew: item.autoRenew.BOOL } : {}),
  };
}
