import { DynamoDBClient, GetItemCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';

import { SubscriptionKeys } from './subscription-store.ts';

export interface BillingRow {
  subscriptionStatus?: string;
  subscriptionId?: string;
  trialEndsAt?: string;
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
  deletedAt?: string;
}

export interface TrialRowDeps {
  dynamo: DynamoDBClient;
  billingTableName: string;
  userInfoTableName: string;
}

export async function readBilling(
  accountId: string,
  deps: TrialRowDeps,
): Promise<BillingRow | undefined> {
  const { Item } = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.billingTableName,
      Key: subscriptionKey(accountId),
      ConsistentRead: true,
    }),
  );
  if (!Item) return undefined;
  return billingRow(unmarshall(Item));
}

export async function readProfile(
  accountId: string,
  deps: TrialRowDeps,
): Promise<{ deleting: boolean } | undefined> {
  const { Item } = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.userInfoTableName,
      Key: { pk: { S: SubscriptionKeys.orgPk(accountId) }, sk: { S: 'PROFILE' } },
      ConsistentRead: true,
    }),
  );
  if (!Item) return undefined;
  const raw = unmarshall(Item);
  return { deleting: raw.deleting === true };
}

function subscriptionKey(accountId: string): Record<string, AttributeValue> {
  return { pk: { S: SubscriptionKeys.orgPk(accountId) }, sk: { S: SubscriptionKeys.sk() } };
}

function billingRow(raw: Record<string, unknown>): BillingRow {
  return {
    subscriptionStatus: asString(raw.subscriptionStatus),
    subscriptionId: asString(raw.subscriptionId),
    trialEndsAt: asString(raw.trialEndsAt),
    trialStorageLimitBytes: asNumber(raw.trialStorageLimitBytes),
    trialEgressLimitBytes: asNumber(raw.trialEgressLimitBytes),
    deletedAt: asString(raw.deletedAt),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}
