// Claims an apply attempt while the conversion lease is still held.
//
// A same-attempt retry after the claim window is the crashed attempt. That
// reclaim marks the outcome uncertain until a later save proves it succeeded.

import { TransactWriteItemsCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

const LEASE = 'CONTRACT_CONVERSION_LEASE';

// invoiceHeld and awaitingCycle move together. A confirmed hold is not put
// back to waiting, and waiting is written only while the hold is not already stored.
export function awaitingCycleWrite(input: {
  awaitingCycle: boolean | undefined;
  invoiceHeld: boolean | undefined;
  names: Record<string, string>;
  values: Record<string, unknown>;
  sets: string[];
}): string {
  if (input.awaitingCycle !== true && input.awaitingCycle !== false && input.invoiceHeld !== true) {
    return '';
  }
  const waiting = input.awaitingCycle === true && input.invoiceHeld !== true;
  input.names['#awaitingCycle'] = 'awaitingCycle';
  input.values[':awaitingCycle'] = waiting;
  input.sets.push('#awaitingCycle = :awaitingCycle');
  if (!waiting) return '';
  input.names['#invoiceHeld'] = 'invoiceHeld';
  input.values[':notHeld'] = false;
  return ' AND (attribute_not_exists(#invoiceHeld) OR #invoiceHeld = :notHeld)';
}

export async function claimRecord(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    attempt: number;
    approverId: string;
    now: Date;
    version: number;
    previewHash: string;
    markUncertain?: boolean;
  },
): Promise<boolean> {
  const expires = new Date(input.now.getTime() + 2 * 60 * 1000).toISOString();
  const uncertain = input.markUncertain
    ? ', outcomeUncertain = :uncertain, safeToClose = :safe'
    : '';
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: marshall({ pk: `ORG#${input.orgId}`, sk: LEASE }),
              ConditionExpression: 'conversionId = :id',
              UpdateExpression: 'SET touchedAt = :now',
              ExpressionAttributeValues: marshall({
                ':id': input.conversionId,
                ':now': input.now.toISOString(),
              }),
            },
          },
          {
            Update: {
              TableName: tableName,
              Key: marshall({
                pk: `ORG#${input.orgId}`,
                sk: `CONTRACT_CONVERSION#${input.conversionId}`,
              }),
              ConditionExpression:
                'version = :version AND previewHash = :hash AND ' +
                '((#state = :previewed AND :attempt = :one) OR (#state = :failed AND #attempt = :prior) OR ' +
                '(#state = :applying AND #attempt = :attempt AND (attribute_not_exists(applyExpiresAt) OR applyExpiresAt < :now)))',
              UpdateExpression:
                'SET #state = :applying, #attempt = :attempt, approverId = :approver, updatedAt = :now, applyExpiresAt = :expires, version = :next' +
                uncertain,
              ExpressionAttributeNames: { '#state': 'state', '#attempt': 'attempt' },
              ExpressionAttributeValues: marshall({
                ':previewed': 'previewed',
                ':failed': 'failed',
                ':applying': 'applying',
                ':attempt': input.attempt,
                ':prior': input.attempt - 1,
                ':one': 1,
                ':approver': input.approverId,
                ':now': input.now.toISOString(),
                ':expires': expires,
                ':version': input.version,
                ':hash': input.previewHash,
                ':next': input.version + 1,
                ...(input.markUncertain ? { ':uncertain': true, ':safe': false } : {}),
              }),
            },
          },
        ],
      }),
    );
    return true;
  } catch (error) {
    if (isConditional(error) || isCanceled(error)) return false;
    throw error;
  }
}

function isConditional(error: unknown): boolean {
  return named(error, 'ConditionalCheckFailedException');
}

function isCanceled(error: unknown): boolean {
  return named(error, 'TransactionCanceledException');
}

function named(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name;
}
