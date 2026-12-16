// A later hold of an invoice that is already confirmed.
//
// confirmStoredHold refuses to replace a snapshot whose digest differs.
// This write records the new observation so the review sees the live draft.

import { UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';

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
  const invoice = { ...input.invoice, waitingForRelease: true };
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: 'version = :seen AND firstInvoice.id = :id AND invoiceHeld = :held',
        UpdateExpression:
          'SET firstInvoice = :invoice, holdSnapshot = :snapshot, awaitingCycle = :waiting, version = :next',
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':id': invoice.id,
          ':invoice': invoice,
          ':held': true,
          ':waiting': false,
          ':snapshot': input.holdSnapshot,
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
  const saved = await refreshStoredHold(input.deps.dynamo, input.deps.billingTableName, {
    orgId: input.record.orgId,
    conversionId: input.record.conversionId,
    invoice: input.stored,
    holdSnapshot: input.holdSnapshot,
    version: current.version,
  });
  if (!saved) throw new Error('first_invoice_not_held');
  input.record.version = current.version + 1;
  input.record.holdSnapshot = input.holdSnapshot;
  input.record.firstInvoice = input.stored;
  input.record.invoiceHeld = true;
  input.record.awaitingCycle = false;
  return report(input.record, input.read, input.deps);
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
