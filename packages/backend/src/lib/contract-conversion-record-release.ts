// The first-invoice claim and the release claim.
//
// The first invoice is recorded once, before Stripe is told to hold it. A
// release is claimed before pay or send, and a repeat cannot replace the
// actor or the time.

import { GetItemCommand, UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import type { ConversionRecord, StoredInvoice } from './contract-conversion-record.ts';

export async function claimStoredFirstInvoice(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    invoiceId: string;
    version: number;
  },
): Promise<'claimed' | 'same' | 'other'> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: 'version = :seen AND attribute_not_exists(firstInvoice)',
        UpdateExpression: 'SET firstInvoice = :invoice, version = :next',
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':next': input.version + 1,
          ':invoice': input.invoice,
        }),
      }),
    );
    return 'claimed';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (current?.firstInvoice?.id === input.invoiceId) return 'same';
    if (current?.firstInvoice) return 'other';
    throw error;
  }
}

export async function beginStoredRelease(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; actorId: string; now: Date },
): Promise<'claimed' | 'already' | 'unavailable'> {
  const current = await readRecord(client, tableName, input.orgId, input.conversionId);
  if (!current) return 'unavailable';
  if (current.releasedAt) return 'already';
  if (!releaseReady(current)) return 'unavailable';
  const until = new Date(input.now.getTime() + 2 * 60 * 1000).toISOString();
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND #state = :succeeded AND attribute_not_exists(releasedAt) AND ' +
          '(attribute_not_exists(releasingUntil) OR releasingUntil < :now OR releasingBy = :actor)',
        UpdateExpression: 'SET releasingBy = :actor, releasingUntil = :until, version = :next',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: marshall({
          ':seen': current.version,
          ':succeeded': 'succeeded',
          ':now': input.now.toISOString(),
          ':actor': input.actorId,
          ':until': until,
          ':next': current.version + 1,
        }),
      }),
    );
    return 'claimed';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const again = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (again?.releasedAt) return 'already';
    return 'unavailable';
  }
}

export async function finishStoredRelease(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    at: string;
    invoice: StoredInvoice;
    version: number;
  },
): Promise<boolean> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND attribute_not_exists(releasedAt) AND releasingBy = :actor',
        UpdateExpression:
          'SET firstInvoice = :invoice, releasedBy = :actor, releasedAt = :at, version = :next REMOVE releasingBy, releasingUntil',
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':actor': input.actorId,
          ':at': input.at,
          ':invoice': input.invoice,
          ':next': input.version + 1,
        }),
      }),
    );
    return true;
  } catch (error) {
    if (isConditional(error)) return false;
    throw error;
  }
}

export async function markStoredReleasePayment(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; invoice: StoredInvoice; version: number },
): Promise<void> {
  await client.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: marshall(recordKey(input.orgId, input.conversionId)),
      ConditionExpression: 'version = :seen AND attribute_not_exists(releasedAt)',
      UpdateExpression:
        'SET firstInvoice = :invoice, version = :next REMOVE releasingBy, releasingUntil',
      ExpressionAttributeValues: marshall({
        ':seen': input.version,
        ':invoice': input.invoice,
        ':next': input.version + 1,
      }),
    }),
  );
}

function releaseReady(record: ConversionRecord): boolean {
  return record.state === 'succeeded' && record.firstInvoice?.waitingForRelease === true;
}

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

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}
