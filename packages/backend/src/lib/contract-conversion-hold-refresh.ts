// A later hold of an invoice that is already confirmed.
//
// confirmStoredHold refuses to replace a snapshot whose digest differs.
// The confirmed snapshot stays. The new read is stored beside it.

import { UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { noteChangedHoldReview } from './contract-conversion-hold-read.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';

export interface ChangedHoldObservation {
  invoice: StoredInvoice;
  holdSnapshot: NonNullable<ConversionRecord['holdSnapshot']>;
  /** The record version this observation was checked against. */
  version: number;
}

export async function refreshStoredHold(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    holdSnapshot: NonNullable<ConversionRecord['holdSnapshot']>;
    version: number;
  },
): Promise<boolean> {
  const observation: ChangedHoldObservation = {
    invoice: { ...input.invoice, waitingForRelease: true },
    holdSnapshot: input.holdSnapshot,
    version: input.version,
  };
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND invoiceHeld = :held AND firstInvoice.id = :id AND ' +
          'attribute_not_exists(releasedAt) AND firstInvoice.waitingForRelease = :waiting AND ' +
          '(attribute_not_exists(invoiceMismatch) OR invoiceMismatch.#review = :pending) AND ' +
          '(attribute_not_exists(changedHoldObservation) OR changedHoldObservation.holdSnapshot.readAt < :readAt)',
        UpdateExpression: 'SET changedHoldObservation = :observation, version = :next',
        ExpressionAttributeNames: { '#review': 'review' },
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':id': observation.invoice.id,
          ':held': true,
          ':waiting': true,
          ':pending': 'pending',
          ':observation': observation,
          ':readAt': input.holdSnapshot.readAt ?? '',
          ':next': input.version + 1,
        }),
      }),
    );
    return true;
  } catch (error) {
    if (!isConditional(error)) throw error;
    return false;
  }
}

export async function observeChangedHold<T>(
  input: {
    record: ConversionRecord;
    read: Stripe.Invoice;
    stored: StoredInvoice;
    holdSnapshot: NonNullable<ConversionRecord['holdSnapshot']>;
    deps: ContractConversionDeps;
  },
  report: (
    record: ConversionRecord,
    read: Stripe.Invoice,
    deps: ContractConversionDeps,
  ) => Promise<T>,
): Promise<T> {
  const current = await conversionStore(input.deps.dynamo, input.deps.billingTableName).get(
    input.record.orgId,
    input.record.conversionId,
  );
  if (current?.invoiceHeld !== true || current.firstInvoice?.id !== input.read.id) {
    throw new Error('first_invoice_not_held');
  }
  if (current.holdSnapshot?.snapshotDigest) {
    input.record.holdSnapshot = current.holdSnapshot;
    input.record.firstInvoice = current.firstInvoice;
  }
  const saved = await refreshStoredHold(input.deps.dynamo, input.deps.billingTableName, {
    orgId: input.record.orgId,
    conversionId: input.record.conversionId,
    invoice: input.stored,
    holdSnapshot: input.holdSnapshot,
    version: current.version,
  });
  if (saved) {
    input.record.version = current.version + 1;
    input.record.changedHoldObservation = {
      invoice: { ...input.stored, waitingForRelease: true },
      holdSnapshot: input.holdSnapshot,
      version: current.version,
    };
  } else if (!(await sameObservationRead(input))) {
    throw new Error('first_invoice_not_held');
  }
  input.record.invoiceHeld = true;
  input.record.awaitingCycle = false;
  await noteChangedHoldReview(input.record, input.read, input.deps);
  return await report(input.record, input.read, input.deps);
}

async function sameObservationRead(input: {
  record: ConversionRecord;
  holdSnapshot: NonNullable<ConversionRecord['holdSnapshot']>;
  deps: ContractConversionDeps;
}): Promise<boolean> {
  const kept = await conversionStore(input.deps.dynamo, input.deps.billingTableName).get(
    input.record.orgId,
    input.record.conversionId,
  );
  const existing = kept?.changedHoldObservation?.holdSnapshot;
  const incoming = input.holdSnapshot.readAt ?? '';
  // The same read is the same time and the same digest. A different digest is
  // a different observation even when the clock did not move.
  return (
    typeof existing?.readAt === 'string' &&
    existing.readAt === incoming &&
    existing.readAt !== '' &&
    existing.snapshotDigest === input.holdSnapshot.snapshotDigest
  );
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
