// A terminal conversion and its lease are one transaction.
//
// If that transaction is lost after the record was written, a replay clears
// a lease that still names this conversion.

import {
  GetItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { auditPut, storedAuditMatches, writeAudit } from './contract-conversion-record-audit.ts';
import type {
  ConversionAudit,
  ConversionRecord,
  ConversionState,
} from './contract-conversion-record.ts';

const LEASE = 'CONTRACT_CONVERSION_LEASE';

export async function finishStoredTerminal(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    /** Written in the same transaction as the state change. A retry writes it again. */
    audit?: ConversionAudit;
  },
): Promise<boolean> {
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: terminalItems(tableName, input),
      }),
    );
    return true;
  } catch (error) {
    if (!isCanceled(error)) throw error;
    return repairTerminal(client, tableName, input);
  }
}

function terminalItems(
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    audit?: ConversionAudit;
  },
): object[] {
  const items: object[] = [recordUpdate(tableName, input), leaseUpdate(tableName, input)];
  if (input.audit) items.push(auditPut(tableName, input.audit));
  return items;
}

function recordUpdate(
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: ConversionState;
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
  },
) {
  const names: Record<string, string> = { '#version': 'version', '#state': 'state' };
  const values: Record<string, unknown> = {
    ':seen': input.version,
    ':from': input.from,
    ':state': input.state,
    ':actor': input.actorId,
    ':at': input.at,
    ':next': input.version + 1,
  };
  let condition = '#version = :seen AND #state = :from';
  if (input.requireNothingWritten) {
    condition += ' AND anythingWritten = :nothing AND outcomeUncertain = :certain';
    values[':nothing'] = false;
    values[':certain'] = false;
  }
  const actorField = input.state === 'closed' ? 'closedBy' : 'resolvedBy';
  const atField = input.state === 'closed' ? 'closedAt' : 'resolvedAt';
  return {
    Update: {
      TableName: tableName,
      Key: marshall(recordKey(input.orgId, input.conversionId)),
      ConditionExpression: condition,
      UpdateExpression: `SET #state = :state, ${actorField} = :actor, ${atField} = :at, #version = :next`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: marshall(values),
    },
  };
}

function leaseUpdate(tableName: string, input: { orgId: string; conversionId: string }) {
  return {
    Update: {
      TableName: tableName,
      Key: marshall({ pk: `ORG#${input.orgId}`, sk: LEASE }),
      ConditionExpression: 'conversionId = :id',
      UpdateExpression: 'SET conversionId = :none',
      ExpressionAttributeValues: marshall({ ':id': input.conversionId, ':none': '' }),
    },
  };
}

async function repairTerminal(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    audit?: ConversionAudit;
  },
): Promise<boolean> {
  const current = await readRecord(client, tableName, input.orgId, input.conversionId);
  if (!current) return false;
  if (current.version !== input.version) {
    return proveAndClear(client, tableName, current, input);
  }
  if (current.state === input.state) {
    await writeRepairAudit(client, tableName, input.audit);
    return proveAndClear(client, tableName, current, input);
  }
  if (current.state !== input.from) return false;
  if (input.requireNothingWritten && (current.anythingWritten || current.outcomeUncertain)) {
    return false;
  }
  const lease = await readLease(client, tableName, input.orgId);
  if (lease?.conversionId !== input.conversionId) return false;
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: terminalItems(tableName, { ...input, version: current.version }),
      }),
    );
    return true;
  } catch (error) {
    if (!isCanceled(error)) throw error;
    const again = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (!again || again.state !== input.state) return false;
    await writeRepairAudit(client, tableName, input.audit);
    return proveAndClear(client, tableName, again, input);
  }
}

async function proveAndClear(
  client: DynamoDBClient,
  tableName: string,
  current: ConversionRecord,
  input: {
    orgId: string;
    conversionId: string;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    audit?: ConversionAudit;
  },
): Promise<boolean> {
  if (!(await operationProven(client, tableName, current, input))) return false;
  await clearLease(client, tableName, input.orgId, input.conversionId);
  return true;
}

async function operationProven(
  client: DynamoDBClient,
  tableName: string,
  current: ConversionRecord,
  input: {
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    audit?: ConversionAudit;
  },
): Promise<boolean> {
  if (current.state !== input.state || !input.audit) return false;
  const actor = input.state === 'closed' ? current.closedBy : current.resolvedBy;
  if (actor !== input.actorId || current.attempt !== input.audit.attempt) return false;
  if (input.audit.actorId !== input.actorId || input.audit.outcome !== input.state) return false;
  return storedAuditMatches(client, tableName, input.audit);
}

async function writeRepairAudit(
  client: DynamoDBClient,
  tableName: string,
  audit: ConversionAudit | undefined,
): Promise<void> {
  if (!audit) return;
  await writeAudit(client, tableName, audit);
}

async function readLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
): Promise<{ conversionId?: string } | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  return unmarshall(response.Item) as { conversionId?: string };
}

async function clearLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
  conversionId: string,
): Promise<void> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
        ConditionExpression: 'conversionId = :id',
        UpdateExpression: 'SET conversionId = :none',
        ExpressionAttributeValues: marshall({ ':id': conversionId, ':none': '' }),
      }),
    );
  } catch (error) {
    if (isConditional(error)) return;
    throw error;
  }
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
  const record = unmarshall(response.Item) as ConversionRecord & { pk?: string; sk?: string };
  delete record.pk;
  delete record.sk;
  return record;
}

function isCanceled(error: unknown): boolean {
  return named(error, 'TransactionCanceledException');
}

function isConditional(error: unknown): boolean {
  return named(error, 'ConditionalCheckFailedException');
}

function named(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name;
}
