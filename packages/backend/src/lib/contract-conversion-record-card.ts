// The Checkout session and the card it produced, written while the conversion is open.

import { UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

const OPEN_CONVERSION = '#state IN (:previewed, :applying, :failed)';

export async function noteCardSetupSession(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    sessionId: string;
    previewHash: string;
    now: Date;
  },
): Promise<boolean> {
  return updateCard(client, tableName, input, {
    update:
      'SET cardSetupSessionId = :session, cardSetupSessionIds = list_append(if_not_exists(cardSetupSessionIds, :empty), :one), updatedAt = :now, version = if_not_exists(version, :zero) + :step',
    condition: `${OPEN_CONVERSION} AND previewHash = :hash AND attribute_not_exists(cardPaymentMethodId)`,
    values: {
      ':session': input.sessionId,
      ':hash': input.previewHash,
      ':now': input.now.toISOString(),
      ':empty': [],
      ':one': [input.sessionId],
      ':zero': 0,
      ':step': 1,
    },
  });
}

export async function noteCardReady(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    sessionId: string;
    paymentMethodId: string;
    previewHash: string;
    now: Date;
  },
): Promise<boolean> {
  return updateCard(client, tableName, input, {
    update:
      'SET cardPaymentMethodId = :pm, updatedAt = :now, version = if_not_exists(version, :zero) + :step',
    condition: `contains(cardSetupSessionIds, :session) AND attribute_not_exists(cardPaymentMethodId) AND previewHash = :hash AND ${OPEN_CONVERSION}`,
    values: {
      ':session': input.sessionId,
      ':pm': input.paymentMethodId,
      ':hash': input.previewHash,
      ':now': input.now.toISOString(),
      ':zero': 0,
      ':step': 1,
    },
  });
}

async function updateCard(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string },
  change: { update: string; condition: string; values: Record<string, unknown> },
): Promise<boolean> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        UpdateExpression: change.update,
        ConditionExpression: change.condition,
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: marshall({
          ...change.values,
          ':previewed': 'previewed',
          ':applying': 'applying',
          ':failed': 'failed',
        }),
      }),
    );
    return true;
  } catch (error) {
    if (isConditional(error)) return false;
    throw error;
  }
}

function recordKey(orgId: string, conversionId: string) {
  return { pk: `ORG#${orgId}`, sk: `CONTRACT_CONVERSION#${conversionId}` };
}

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}
