// The emailed-invoice send is prepared, then uncertain, then confirmed.
//
// Uncertain is stored immediately before Stripe is asked. Inside 24 hours a
// retry uses the same idempotency key. Outside that window the send has to
// be reconciled before another request is made. Confirmed means sentAt is stored.

import {
  GetItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { auditPut } from './contract-conversion-record-audit.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const SEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export function assertSendWindow(record: ConversionRecord, now: Date): void {
  if (record.emailSendState !== 'uncertain' && record.emailSendState !== 'prepared') return;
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
  if (!deps.applyEnabled) {
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  }
  if (input.evidence.trim() === '') {
    refuseConversion(
      'invoice_send_unreconciled',
      'Reconciling a send needs the evidence that was checked.',
    );
  }
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const record = await store.get(input.orgId, input.backendConversionId);
  if (!record || !reconcilableSend(record, deps.now)) {
    refuseConversion(
      'invoice_send_unreconciled',
      'Only an uncertain send, or a prepared send whose window has expired, can be reconciled.',
    );
  }
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  if (record.releasingUntil && record.releasingUntil >= deps.now.toISOString()) {
    refuseConversion('invoice_send_unreconciled', 'A release is still in progress.');
  }
  const evidence = await invoiceSendEvidence(invoiceId, record.emailSendPreparedAt, deps);
  if (evidence === 'unknown') {
    refuseConversion('invoice_send_unreconciled', 'Stripe send evidence could not be read.');
  }
  refuseUnsentDisposition(input.disposition, evidence === 'sent');
  const state = input.disposition === 'confirmed' ? 'confirmed' : 'prepared';
  const at = deps.now.toISOString();
  const wrote = await commitReconciledSend(deps.dynamo, deps.billingTableName, {
    record,
    state,
    at,
    actorId: input.actor.id,
    disposition: input.disposition,
    evidence: input.evidence,
  });
  const fresh = await readRecord(
    deps.dynamo,
    deps.billingTableName,
    record.orgId,
    record.conversionId,
  );
  if (!wrote || fresh?.emailSendState !== state) {
    refuseConversion('invoice_send_unreconciled', 'The send state was not stored.');
  }
  return { ok: true, action: 'reconcile_send', emailSendState: state };
}

const EVENT_RETENTION_MS = 29 * 24 * 60 * 60 * 1000;
const EVENT_MARGIN_MS = 5 * 60 * 1000;
const EVENT_PAGE_LIMIT = 10;

async function invoiceSendEvidence(
  invoiceId: string,
  preparedAt: string | undefined,
  deps: ContractConversionDeps,
): Promise<'sent' | 'unsent' | 'unknown'> {
  const gte = sendEvidenceSince(preparedAt, deps.now);
  if (gte === undefined) return 'unknown';
  try {
    return await readSendEvents(invoiceId, gte, deps);
  } catch {
    return 'unknown';
  }
}

function sendEvidenceSince(preparedAt: string | undefined, now: Date): number | undefined {
  if (!preparedAt) return undefined;
  const preparedMs = Date.parse(preparedAt);
  if (!Number.isFinite(preparedMs)) return undefined;
  // Stripe keeps events for about 30 days. Older than 29 days is unknown, so
  // confirm and retry both stay refused. The manual path is to look at the
  // invoice in Stripe. This action does not invent a send it can no longer read.
  if (preparedMs < now.getTime() - EVENT_RETENTION_MS) return undefined;
  return Math.floor((preparedMs - EVENT_MARGIN_MS) / 1000);
}

async function readSendEvents(
  invoiceId: string,
  gte: number,
  deps: ContractConversionDeps,
): Promise<'sent' | 'unsent' | 'unknown'> {
  let startingAfter: string | undefined;
  let saw = false;
  const seenCursors = new Set<string>();
  for (let pageNumber = 0; pageNumber < EVENT_PAGE_LIMIT; pageNumber += 1) {
    const page = await deps.stripe.events.list({
      type: 'invoice.sent',
      limit: 100,
      created: { gte },
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const read = readSendPage(page, invoiceId, gte);
    if (read === 'unknown') return 'unknown';
    if (read === 'sent') saw = true;
    const next = nextSendCursor(page, startingAfter, saw, seenCursors);
    if (next.done) return next.done;
    startingAfter = next.cursor;
  }
  // Ten pages of 100 is 1,000 events. A longer list is unknown, same as a
  // failed read: confirm and retry both stay refused.
  return 'unknown';
}

function nextSendCursor(
  page: { data?: { id?: string }[]; has_more?: unknown },
  startingAfter: string | undefined,
  saw: boolean,
  seenCursors: Set<string>,
):
  | { done: 'sent' | 'unsent' | 'unknown'; cursor?: undefined }
  | { done?: undefined; cursor: string } {
  // An empty continuation is not "unsent". The list stopped before it ended.
  if (startingAfter !== undefined && Array.isArray(page.data) && page.data.length === 0) {
    return { done: 'unknown' };
  }
  const cursor = page.data?.at(-1)?.id;
  // Any cursor already used, not only the previous page, means the list looped.
  if (cursor && (cursor === startingAfter || seenCursors.has(cursor))) return { done: 'unknown' };
  if (!page.has_more) return { done: saw ? 'sent' : 'unsent' };
  if (!cursor) return { done: 'unknown' };
  seenCursors.add(cursor);
  return { cursor };
}

function readSendPage(
  page: { data: unknown; has_more: unknown },
  invoiceId: string,
  gte: number,
): 'sent' | 'unsent' | 'unknown' {
  if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') return 'unknown';
  let saw = false;
  for (const event of page.data) {
    const id = sentInvoiceId(event, gte);
    if (id === undefined) return 'unknown';
    if (id === invoiceId) saw = true;
  }
  return saw ? 'sent' : 'unsent';
}

function sentInvoiceId(event: unknown, gte: number): string | null | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  if (record.type !== 'invoice.sent') return null;
  if (typeof record.created !== 'number') return undefined;
  if (record.created < gte) return null;
  const data = asRecord(record.data);
  const object = asRecord(data?.object);
  const id = object?.id;
  if (typeof id !== 'string' || id === '') return undefined;
  return id;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return value as Record<string, unknown>;
}

async function commitReconciledSend(
  client: DynamoDBClient,
  tableName: string,
  input: {
    record: ConversionRecord;
    state: 'confirmed' | 'prepared';
    at: string;
    actorId: string;
    disposition: 'confirmed' | 'retry';
    evidence: string;
  },
): Promise<boolean> {
  const { record, state, at } = input;
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = {
    ':seen': record.version,
    ':next': record.version + 1,
    ':uncertain': 'uncertain',
    ':prepared': 'prepared',
    ':state': state,
    ':now': at,
    ':emailOp': record.emailSendOperationId,
  };
  let expression = 'SET emailSendState = :state, #version = :next';
  if (state === 'confirmed' && record.firstInvoice) {
    values[':confirmedAt'] = at;
    values[':invoice'] = {
      ...record.firstInvoice,
      sentAt: record.firstInvoice.sentAt ?? at,
      paymentStatus: 'sent',
    };
    expression += ', emailSendConfirmedAt = :confirmedAt, firstInvoice = :invoice';
  }
  if (state === 'prepared') {
    values[':preparedAt'] = at;
    expression += ', emailSendPreparedAt = :preparedAt';
  }
  const audit: ConversionAudit = {
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'release',
    actorId: input.actorId,
    at,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    approverId: input.actorId,
    attempt: record.attempt,
    outcome: input.disposition === 'confirmed' ? 'send_confirmed' : 'send_retry',
    operationId: `reconcile-${record.conversionId}-${input.disposition}-${at}`,
    evidence: input.evidence,
  };
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: marshall(recordKey(record.orgId, record.conversionId)),
              ConditionExpression:
                '#version = :seen AND (emailSendState = :uncertain OR emailSendState = :prepared) AND emailSendOperationId = :emailOp AND (attribute_not_exists(releasingUntil) OR releasingUntil < :now)',
              UpdateExpression: expression,
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: marshall(values),
            },
          },
          auditPut(tableName, audit),
        ],
      }),
    );
    return true;
  } catch (error) {
    if (!isCanceled(error)) throw error;
    return false;
  }
}

function isCanceled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TransactionCanceledException'
  );
}

function reconcilableSend(record: ConversionRecord | undefined, now: Date): boolean {
  if (!record?.emailSendOperationId) return false;
  if (record.emailSendState === 'uncertain') return true;
  if (record.emailSendState !== 'prepared' || !record.emailSendPreparedAt) return false;
  return Date.parse(record.emailSendPreparedAt) + SEND_WINDOW_MS < now.getTime();
}

function refuseUnsentDisposition(disposition: 'confirmed' | 'retry', sent: boolean): void {
  if (disposition === 'confirmed' && !sent) {
    refuseConversion('invoice_send_unreconciled', 'Stripe has not sent this invoice.');
  }
  if (disposition === 'retry' && sent) {
    refuseConversion('invoice_send_unreconciled', 'Stripe has already sent this invoice.');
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
