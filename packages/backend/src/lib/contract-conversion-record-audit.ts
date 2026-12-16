// One audit item per operation. A retry of the same operation is the same item.
// A different actor, attempt, or outcome on that key is a conflict, not a retry.

import { GetItemCommand, PutItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

export interface ConversionAudit {
  orgId: string;
  conversionId: string;
  kind: 'intent' | 'release' | 'close' | 'handoff' | 'apply' | 'resolve' | 'hold';
  actorId: string;
  at: string;
  previewHash: string;
  requesterId: string;
  approverId?: string;
  attempt: number;
  outcome: string;
  /** Separates repeated declines, handoffs, and resolves that share an attempt. */
  operationId?: string;
  /** What the approver saw when reconciling an emailed send. */
  evidence?: string;
  /** Decision 39. Present on the approval audit. */
  termYears?: 1 | 2 | 3;
  termEndAt?: string;
}

export function auditPut(tableName: string, item: ConversionAudit) {
  return {
    Put: {
      TableName: tableName,
      Item: marshall({ ...auditItemKey(item), ...item }, { removeUndefinedValues: true }),
      ConditionExpression: 'attribute_not_exists(sk)',
    },
  };
}

function auditItemKey(item: ConversionAudit): { pk: string; sk: string } {
  return { pk: `ORG#${item.orgId}`, sk: auditKey(item) };
}

export async function storedAuditState(
  client: DynamoDBClient,
  tableName: string,
  item: ConversionAudit,
): Promise<'match' | 'missing' | 'conflict'> {
  const existing = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall(auditItemKey(item)),
      ConsistentRead: true,
    }),
  );
  if (!existing.Item) return 'missing';
  return sameAudit(unmarshall(existing.Item), item) ? 'match' : 'conflict';
}

export async function storedAuditMatches(
  client: DynamoDBClient,
  tableName: string,
  item: ConversionAudit,
): Promise<boolean> {
  const existing = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall(auditItemKey(item)),
      ConsistentRead: true,
    }),
  );
  if (!existing.Item) return false;
  return sameAudit(unmarshall(existing.Item), item);
}

export async function writeAudit(
  client: DynamoDBClient,
  tableName: string,
  item: ConversionAudit,
): Promise<void> {
  const writing = await replayedAudit(client, tableName, item);
  const key = auditItemKey(writing);
  try {
    await client.send(
      new PutItemCommand({
        TableName: tableName,
        Item: marshall({ ...key, ...writing }, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
  } catch (error) {
    if (!isConditional(error)) throw error;
    const existing = await client.send(
      new GetItemCommand({ TableName: tableName, Key: marshall(key), ConsistentRead: true }),
    );
    if (existing.Item && auditMatchesWinner(unmarshall(existing.Item), writing)) return;
    throw error;
  }
}

async function replayedAudit(
  client: DynamoDBClient,
  tableName: string,
  item: ConversionAudit,
): Promise<ConversionAudit> {
  const existing = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall(auditItemKey(item)),
      ConsistentRead: true,
    }),
  );
  if (!existing.Item) return item;
  const stored = unmarshall(existing.Item);
  if (typeof stored.at !== 'string') return item;
  const replay = { ...item, at: stored.at };
  return sameAudit(stored, replay) ? replay : item;
}

function auditKey(item: ConversionAudit): string {
  const operation = item.operationId ?? `${item.kind}-${item.attempt}-${item.outcome}`;
  return `CONTRACT_AUDIT#${item.conversionId}#${item.kind}#${item.attempt}#${item.outcome}#${operation}`;
}

function auditMatchesWinner(existing: Record<string, unknown>, item: ConversionAudit): boolean {
  const winnerAt = typeof existing.at === 'string' ? existing.at : item.at;
  return sameAudit(existing, { ...item, at: winnerAt });
}

function sameAudit(existing: Record<string, unknown>, item: ConversionAudit): boolean {
  return (
    existing.kind === item.kind &&
    existing.attempt === item.attempt &&
    existing.outcome === item.outcome &&
    existing.actorId === item.actorId &&
    existing.at === item.at &&
    existing.conversionId === item.conversionId &&
    existing.operationId === item.operationId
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
