// The card set_customer_card is about to make the customer default.
//
// The intent is stored before the Stripe update. A retry that finds the same
// intent and the same live default does not update the customer again.

import { GetItemCommand, UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import type { ConversionRecord } from './contract-conversion-record.ts';

export async function rememberCardIntent(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; methodId: string; version: number },
): Promise<'stored' | 'present' | 'conflict'> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND (attribute_not_exists(cardSetIntentId) OR cardSetIntentId = :method)',
        UpdateExpression: 'SET cardSetIntentId = :method, version = :next',
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':next': input.version + 1,
          ':method': input.methodId,
        }),
      }),
    );
    return 'stored';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (current?.cardSetIntentId === input.methodId) return 'present';
    return 'conflict';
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

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}
