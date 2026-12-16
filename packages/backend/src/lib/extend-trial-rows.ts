import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';

import { refuse } from './extend-trial-error.ts';

/**
 * BillingTable and UserInfoTable keys for an org. Written out here so this
 * module does not import the subscription store, which pulls in sst.
 * `ORG#{orgId}` / `SUBSCRIPTION` and `ORG#{orgId}` / `PROFILE` are those keys.
 */
export function orgPk(accountId: string): string {
  return `ORG#${accountId}`;
}

/**
 * The org id a billing-row key may name. Blank and a `#` are refused: a hash
 * would select a different row than the one the caller named.
 */
export function requireTrialAccountId(accountId: string | undefined): string {
  const id = accountId?.trim() ?? '';
  if (!id || id.includes('#')) refuse('account_required', 'An account id is required.');
  return id;
}

export const SUBSCRIPTION_SK = 'SUBSCRIPTION';
export const PROFILE_SK = 'PROFILE';

/**
 * BillingTable sort-key prefix for one trial or limit change
 * (`TRIAL_CHANGE#{createdAt}#{requestId}`). Account deletion removes every row
 * under this prefix, so the writer and the deleter share it.
 */
export const TRIAL_CHANGE_SK_PREFIX = 'TRIAL_CHANGE#';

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
      Key: { pk: { S: orgPk(accountId) }, sk: { S: SUBSCRIPTION_SK } },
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
      Key: { pk: { S: orgPk(accountId) }, sk: { S: PROFILE_SK } },
      ConsistentRead: true,
    }),
  );
  if (!Item) return undefined;
  const raw = unmarshall(Item);
  return { deleting: raw.deleting === true };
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
