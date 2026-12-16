// The emailed-invoice send is prepared, then uncertain, then confirmed.
//
// Uncertain is stored immediately before Stripe is asked. Inside 24 hours a
// retry uses the same idempotency key. Outside that window the send has to
// be reconciled before another request is made. Confirmed means sentAt is stored.

import { UpdateItemCommand, GetItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const SEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export function assertSendWindow(record: ConversionRecord, now: Date): void {
  if (record.emailSendState !== 'uncertain') return;
  const preparedAt = Date.parse(record.emailSendPreparedAt ?? '');
  if (!Number.isFinite(preparedAt) || now.getTime() - preparedAt > SEND_WINDOW_MS) {
    refuseConversion(
      'invoice_send_unreconciled',
      'The invoice send has to be reconciled before it can be sent again.',
    );
  }
}

export async function ensureSendOperation(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<string> {
  const operationId = record.emailSendOperationId ?? `send-${record.conversionId}-${invoiceId}`;
  if (!record.emailSendOperationId) {
    const saved = await rememberEmailSend(deps.dynamo, deps.billingTableName, {
      orgId: record.orgId,
      conversionId: record.conversionId,
      version: record.version,
      operationId,
      state: 'prepared',
      preparedAt: deps.now.toISOString(),
    });
    if (saved === 'conflict') {
      refuseConversion('invoice_not_held', 'The invoice send could not be stored.');
    }
  }
  await copySendProgress(record, deps);
  return record.emailSendOperationId ?? operationId;
}

export async function markSendUncertain(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.emailSendState === 'uncertain' || record.emailSendState === 'confirmed') return;
  const operationId = record.emailSendOperationId;
  if (!operationId) {
    refuseConversion('invoice_not_held', 'The invoice send could not be stored.');
  }
  const saved = await rememberEmailSend(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    operationId,
    state: 'uncertain',
    markedAt: deps.now.toISOString(),
  });
  if (saved === 'conflict') {
    refuseConversion(
      'invoice_send_unreconciled',
      'The emailed invoice send was not stored as uncertain.',
    );
  }
  await copySendProgress(record, deps);
}

export async function markInvoiceSent(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (!record.firstInvoice || record.firstInvoice.sentAt) return;
  const operationId = record.emailSendOperationId ?? `send-${record.conversionId}-${invoiceId}`;
  const invoice = {
    ...record.firstInvoice,
    sentAt: deps.now.toISOString(),
    paymentStatus: 'sent',
  };
  const saved = await rememberEmailSend(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    operationId,
    state: 'confirmed',
    invoice,
    markedAt: deps.now.toISOString(),
  });
  if (saved === 'conflict') {
    refuseConversion('invoice_not_held', 'The invoice send could not be stored.');
  }
  await copySendProgress(record, deps);
}

async function rememberEmailSend(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    operationId: string;
    state: 'prepared' | 'uncertain' | 'confirmed';
    preparedAt?: string;
    markedAt?: string;
    invoice?: StoredInvoice;
  },
): Promise<'stored' | 'sent' | 'conflict'> {
  const values: Record<string, unknown> = {
    ':seen': input.version,
    ':next': input.version + 1,
    ':op': input.operationId,
    ':state': input.state,
  };
  let expression = 'SET emailSendOperationId = :op, emailSendState = :state, #version = :next';
  let condition =
    '#version = :seen AND (attribute_not_exists(emailSendOperationId) OR emailSendOperationId = :op)';
  if (input.state === 'prepared' && input.preparedAt) {
    expression += ', emailSendPreparedAt = :at';
    values[':at'] = input.preparedAt;
    condition += ' AND (attribute_not_exists(emailSendState) OR emailSendState = :prepared)';
    values[':prepared'] = 'prepared';
  }
  if (input.state === 'uncertain') {
    expression += ', emailSendUncertainAt = :uncertainAt';
    values[':uncertainAt'] = input.markedAt ?? input.preparedAt;
    condition += ' AND emailSendState = :prepared';
    values[':prepared'] = 'prepared';
  }
  if (input.state === 'confirmed') {
    expression += ', emailSendConfirmedAt = :confirmedAt';
    values[':confirmedAt'] = input.markedAt;
  }
  if (input.invoice) {
    expression =
      'SET emailSendOperationId = :op, emailSendState = :state, firstInvoice = :invoice, #version = :next';
    if (input.state === 'confirmed' && input.markedAt) {
      expression += ', emailSendConfirmedAt = :confirmedAt';
    }
    values[':invoice'] = input.invoice;
    condition += ' AND firstInvoice.id = :id';
    values[':id'] = input.invoice.id;
  }
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: condition,
        UpdateExpression: expression,
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: marshall(values),
      }),
    );
    return input.invoice?.sentAt ? 'sent' : 'stored';
  } catch (error) {
    if (!isConditional(error)) throw error;
    return conflictingSend(client, tableName, input);
  }
}

async function conflictingSend(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    operationId: string;
    state: 'prepared' | 'uncertain' | 'confirmed';
    invoice?: StoredInvoice;
  },
): Promise<'stored' | 'sent' | 'conflict'> {
  const current = await readRecord(client, tableName, input.orgId, input.conversionId);
  if (current?.firstInvoice?.sentAt && input.state === 'confirmed') return 'sent';
  if (
    current?.emailSendState === input.state &&
    current.emailSendOperationId === input.operationId
  ) {
    return input.state === 'confirmed' && current.firstInvoice?.sentAt ? 'sent' : 'stored';
  }
  return 'conflict';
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

export async function reconcileEmailSend(
  input: {
    orgId: string;
    backendConversionId: string;
    actor: { id: string };
    disposition: 'confirmed' | 'retry';
    evidence: string;
  },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'reconcile_send';
  emailSendState: 'confirmed' | 'prepared';
}> {
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  if (input.evidence.trim() === '') {
    refuseConversion(
      'invoice_send_unreconciled',
      'Reconciling a send needs the evidence that was checked.',
    );
  }
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const record = await store.get(input.orgId, input.backendConversionId);
  if (!record?.emailSendOperationId || record.emailSendState !== 'uncertain') {
    refuseConversion('invoice_send_unreconciled', 'Only an uncertain send can be reconciled.');
  }
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  refuseUnsentDisposition(input.disposition, invoiceWasSent(invoice));
  const state = input.disposition === 'confirmed' ? 'confirmed' : 'prepared';
  await rememberEmailSend(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    operationId: record.emailSendOperationId,
    state: state === 'confirmed' ? 'confirmed' : 'prepared',
    markedAt: deps.now.toISOString(),
    ...(state === 'confirmed' && record.firstInvoice
      ? {
          invoice: {
            ...record.firstInvoice,
            sentAt: record.firstInvoice.sentAt ?? deps.now.toISOString(),
            paymentStatus: 'sent',
          },
        }
      : {}),
  });
  if (state === 'prepared') {
    await resetUncertainSend(record, deps);
  }
  await store.recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'release',
    actorId: input.actor.id,
    at: deps.now.toISOString(),
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    approverId: input.actor.id,
    attempt: record.attempt,
    outcome: input.disposition === 'confirmed' ? 'send_confirmed' : 'send_retry',
    operationId: `reconcile-${record.conversionId}-${input.disposition}`,
    evidence: input.evidence,
  });
  return { ok: true, action: 'reconcile_send', emailSendState: state };
}

function refuseUnsentDisposition(disposition: 'confirmed' | 'retry', sent: boolean): void {
  if (disposition === 'confirmed' && !sent) {
    refuseConversion('invoice_send_unreconciled', 'Stripe has not sent this invoice.');
  }
  if (disposition === 'retry' && sent) {
    refuseConversion('invoice_send_unreconciled', 'Stripe has already sent this invoice.');
  }
}

function invoiceWasSent(invoice: Stripe.Invoice): boolean {
  // Stripe's Invoice type has no sent flag. The retrieved object carries one
  // when the dashboard or the test recorded that sendInvoice completed.
  return 'sent' in invoice && invoice.sent === true;
}

async function resetUncertainSend(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const operationId = record.emailSendOperationId;
  if (!operationId) {
    refuseConversion('invoice_send_unreconciled', 'Only an uncertain send can be reconciled.');
  }
  try {
    await deps.dynamo.send(
      new UpdateItemCommand({
        TableName: deps.billingTableName,
        Key: marshall(recordKey(record.orgId, record.conversionId)),
        ConditionExpression:
          '#version = :seen AND emailSendState = :uncertain AND emailSendOperationId = :op',
        UpdateExpression: 'SET emailSendState = :prepared, #version = :next',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: marshall({
          ':seen': record.version,
          ':next': record.version + 1,
          ':uncertain': 'uncertain',
          ':prepared': 'prepared',
          ':op': operationId,
        }),
      }),
    );
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(
      deps.dynamo,
      deps.billingTableName,
      record.orgId,
      record.conversionId,
    );
    if (current?.emailSendState === 'prepared' && current.emailSendOperationId === operationId) {
      return;
    }
    refuseConversion('invoice_send_unreconciled', 'The emailed send could not be reset.');
  }
}

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
}

async function copySendProgress(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (!fresh) return;
  record.version = fresh.version;
  if (fresh.emailSendOperationId) record.emailSendOperationId = fresh.emailSendOperationId;
  record.emailSendState = fresh.emailSendState;
  record.emailSendPreparedAt = fresh.emailSendPreparedAt;
  record.emailSendUncertainAt = fresh.emailSendUncertainAt;
  record.emailSendConfirmedAt = fresh.emailSendConfirmedAt;
  if (fresh.firstInvoice) record.firstInvoice = fresh.firstInvoice;
}
