// The conversion record and the one-open-conversion lease, both on the billing table.
//
// A second preview for an org that still has a preview refreshes that record.
// Applying or failed blocks a new one until this one finishes or is closed.
// The apply lock is the status condition: only one update from previewed wins.

import {
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import type { PreviewMaterial } from './contract-conversion-material.ts';

export type ConversionState = 'previewed' | 'applying' | 'succeeded' | 'failed' | 'closed';

export interface StoredInvoice {
  id: string;
  amountCents: string;
  currency: string;
  dueDate: string | null;
  lines: { description: string; amountCents: string }[];
  waitingForRelease: boolean;
}

export interface ConversionRecord {
  orgId: string;
  conversionId: string;
  state: ConversionState;
  attempt: number;
  previewHash: string;
  previewExpiresAt: string;
  material: PreviewMaterial;
  requesterId: string;
  approverId?: string;
  completedSteps: string[];
  lastFailedStep?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  anythingWritten: boolean;
  safeToClose: boolean;
  outcomeUncertain: boolean;
  /** While this is in the future, a second apply of the same attempt waits. */
  applyExpiresAt?: string;
  stripeSubscriptionId?: string;
  firstInvoice?: StoredInvoice;
  wouldMeter?: boolean;
  meterSkipReason?: string;
}

export interface ConversionStore {
  get(orgId: string, conversionId: string): Promise<ConversionRecord | undefined>;
  openFor(orgId: string): Promise<ConversionRecord | undefined>;
  putPreview(record: ConversionRecord): Promise<void>;
  save(record: ConversionRecord): Promise<void>;
  /** Moves previewed or a failed attempt into applying. False when someone else won. */
  claim(input: {
    orgId: string;
    conversionId: string;
    attempt: number;
    approverId: string;
    now: Date;
  }): Promise<boolean>;
  /** Drops the org's open-conversion lease. The record itself stays. */
  release(orgId: string): Promise<void>;
}

export function conversionStore(client: DynamoDBClient, tableName: string): ConversionStore {
  return {
    get: (orgId, conversionId) => readRecord(client, tableName, orgId, conversionId),
    openFor: (orgId) => readOpen(client, tableName, orgId),
    putPreview: (record) => writePreview(client, tableName, record),
    save: (record) => writeRecord(client, tableName, record),
    claim: (input) => claimRecord(client, tableName, input),
    release: (orgId) => releaseLease(client, tableName, orgId),
  };
}

const LEASE = 'CONTRACT_CONVERSION_LEASE';

function recordKey(orgId: string, conversionId: string) {
  return { pk: `ORG#${orgId}`, sk: `CONTRACT_CONVERSION#${conversionId}` };
}

async function readRecord(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
  conversionId: string,
): Promise<ConversionRecord | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall(recordKey(orgId, conversionId)),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  return unmarshall(response.Item) as ConversionRecord;
}

async function readOpen(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
): Promise<ConversionRecord | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  const lease = unmarshall(response.Item) as { conversionId?: string };
  if (!lease.conversionId) return undefined;
  const record = await readRecord(client, tableName, orgId, lease.conversionId);
  if (!record || record.state === 'succeeded' || record.state === 'closed') return undefined;
  return record;
}

async function writePreview(
  client: DynamoDBClient,
  tableName: string,
  record: ConversionRecord,
): Promise<void> {
  await client.send(
    new PutItemCommand({
      TableName: tableName,
      Item: marshall(
        { ...recordKey(record.orgId, record.conversionId), ...record },
        { removeUndefinedValues: true },
      ),
    }),
  );
  await client.send(
    new PutItemCommand({
      TableName: tableName,
      Item: marshall({ pk: `ORG#${record.orgId}`, sk: LEASE, conversionId: record.conversionId }),
    }),
  );
}

async function writeRecord(
  client: DynamoDBClient,
  tableName: string,
  record: ConversionRecord,
): Promise<void> {
  await client.send(
    new PutItemCommand({
      TableName: tableName,
      Item: marshall(
        { ...recordKey(record.orgId, record.conversionId), ...record },
        { removeUndefinedValues: true },
      ),
    }),
  );
}

async function claimRecord(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; attempt: number; approverId: string; now: Date },
): Promise<boolean> {
  const { orgId, conversionId, attempt, approverId, now } = input;
  const key = marshall(recordKey(orgId, conversionId));
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: key,
        ConditionExpression:
          '(#state = :previewed AND :attempt = :one) OR (#state = :failed AND #attempt = :prior) OR ' +
          '(#state = :applying AND #attempt = :attempt AND (attribute_not_exists(applyExpiresAt) OR applyExpiresAt < :now))',
        UpdateExpression:
          'SET #state = :applying, #attempt = :attempt, approverId = :approver, updatedAt = :now, applyExpiresAt = :expires',
        ExpressionAttributeNames: { '#state': 'state', '#attempt': 'attempt' },
        ExpressionAttributeValues: marshall({
          ':previewed': 'previewed',
          ':failed': 'failed',
          ':applying': 'applying',
          ':attempt': attempt,
          ':prior': attempt - 1,
          ':one': 1,
          ':approver': approverId,
          ':now': now.toISOString(),
          ':expires': new Date(now.getTime() + 2 * 60 * 1000).toISOString(),
        }),
      }),
    );
    return true;
  } catch (error) {
    if (isConditional(error)) return false;
    throw error;
  }
}

async function releaseLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
): Promise<void> {
  await client.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
      UpdateExpression: 'SET conversionId = :none',
      ExpressionAttributeValues: marshall({ ':none': '' }),
    }),
  );
}

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}
