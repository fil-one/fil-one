// An apply claim that outlived its lock is failed before anyone continues it.
//
// The update checks the state, attempt, version, expiry, and the lease together.
// A live claim is left applying.

import { TransactWriteItemsCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

const LEASE = 'CONTRACT_CONVERSION_LEASE';

export async function failExpiredApplying(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    attempt: number;
    version: number;
    now: string;
  },
): Promise<boolean> {
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: [leaseCheck(tableName, input), recordFailure(tableName, input)],
      }),
    );
    return true;
  } catch (error) {
    if (isCanceled(error)) return false;
    throw error;
  }
}

function leaseCheck(
  tableName: string,
  input: { orgId: string; conversionId: string; now: string },
) {
  return {
    Update: {
      TableName: tableName,
      Key: marshall({ pk: `ORG#${input.orgId}`, sk: LEASE }),
      ConditionExpression: 'conversionId = :id',
      UpdateExpression: 'SET touchedAt = :now',
      ExpressionAttributeValues: marshall({ ':id': input.conversionId, ':now': input.now }),
    },
  };
}

function recordFailure(
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    attempt: number;
    version: number;
    now: string;
  },
) {
  return {
    Update: {
      TableName: tableName,
      Key: marshall({ pk: `ORG#${input.orgId}`, sk: `CONTRACT_CONVERSION#${input.conversionId}` }),
      ConditionExpression:
        '#state = :applying AND #attempt = :attempt AND #version = :seen AND applyExpiresAt < :now',
      UpdateExpression:
        'SET #state = :failed, lastFailedStep = :step, lastErrorCode = :code, lastErrorMessage = :message, outcomeUncertain = :uncertain, safeToClose = :safe, #version = :next, updatedAt = :now',
      ExpressionAttributeNames: { '#state': 'state', '#attempt': 'attempt', '#version': 'version' },
      ExpressionAttributeValues: marshall({
        ':applying': 'applying',
        ':attempt': input.attempt,
        ':seen': input.version,
        ':now': input.now,
        ':failed': 'failed',
        ':step': 'apply',
        ':code': 'apply_claim_expired',
        ':message': 'The apply claim expired before the conversion finished.',
        ':uncertain': true,
        ':safe': false,
        ':next': input.version + 1,
      }),
    },
  };
}

function isCanceled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TransactionCanceledException'
  );
}
