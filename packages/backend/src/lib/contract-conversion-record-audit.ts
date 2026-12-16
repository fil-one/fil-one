// One audit item per operation. A retry of the same operation is the same item.
// A different actor, attempt, or outcome on that key is a conflict, not a retry.

import { GetItemCommand, PutItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import type { ConversionAudit } from './contract-conversion-record.ts';

export async function writeAudit(
  client: DynamoDBClient,
  tableName: string,
  item: ConversionAudit,
): Promise<void> {
  const key = { pk: `ORG#${item.orgId}`, sk: auditKey(item) };
  try {
    await client.send(
      new PutItemCommand({
        TableName: tableName,
        Item: marshall({ ...key, ...item }, { removeUndefinedValues: true }),
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
  } catch (error) {
    if (!isConditional(error)) throw error;
    const existing = await client.send(
      new GetItemCommand({ TableName: tableName, Key: marshall(key), ConsistentRead: true }),
    );
    if (existing.Item && sameAudit(unmarshall(existing.Item), item)) return;
    throw error;
  }
}

function auditKey(item: ConversionAudit): string {
  const operation = item.operationId ?? `${item.kind}-${item.attempt}-${item.outcome}`;
  return `CONTRACT_AUDIT#${item.conversionId}#${item.kind}#${item.attempt}#${item.outcome}#${operation}`;
}

function sameAudit(existing: Record<string, unknown>, item: ConversionAudit): boolean {
  return (
    existing.kind === item.kind &&
    existing.attempt === item.attempt &&
    existing.outcome === item.outcome &&
    existing.actorId === item.actorId &&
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
