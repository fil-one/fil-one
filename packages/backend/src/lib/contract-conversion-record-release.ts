// The first-invoice claim and the release claim.
//
// The draft id is stored before the fee line is added. A release is claimed
// before pay or send, and a repeat cannot replace the actor or the time.

import { GetItemCommand, UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { sameHoldEvidence, type HoldReadBack } from './contract-conversion-hold-snapshot.ts';
import { samePendingMismatch } from './contract-conversion-mismatch-equal.ts';
import type {
  ConversionRecord,
  InvoiceMismatchState,
  StoredInvoice,
} from './contract-conversion-record.ts';

export async function rememberStoredDraft(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; invoiceId: string; version: number },
): Promise<'saved' | 'same' | 'other' | 'lost'> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          '#version = :seen AND (attribute_not_exists(draftInvoiceId) OR draftInvoiceId = :draft)',
        UpdateExpression: 'SET draftInvoiceId = :draft, #version = :next',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':draft': input.invoiceId,
          ':next': input.version + 1,
        }),
      }),
    );
    return 'saved';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (current?.draftInvoiceId === input.invoiceId) return 'same';
    if (current?.draftInvoiceId) return 'other';
    return 'lost';
  }
}

export async function rememberStoredFeeItem(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; itemId: string; version: number },
): Promise<boolean> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          '#version = :seen AND (attribute_not_exists(feeInvoiceItemId) OR feeInvoiceItemId = :item)',
        UpdateExpression: 'SET feeInvoiceItemId = :item, #version = :next',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':item': input.itemId,
          ':next': input.version + 1,
        }),
      }),
    );
    return true;
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    return current?.feeInvoiceItemId === input.itemId;
  }
}

export async function noteStoredInvoiceMismatch(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    mismatch: InvoiceMismatchState;
    version: number;
    now?: string;
    actorId?: string;
  },
): Promise<boolean> {
  const rejecting = input.mismatch.review === 'rejected';
  const condition = rejecting
    ? '#version = :seen AND invoiceMismatch.#review = :pending AND (attribute_not_exists(releasingUntil) OR releasingUntil < :now)'
    : '#version = :seen AND (attribute_not_exists(invoiceMismatch) OR invoiceMismatch.#review = :pending)';
  const names: Record<string, string> = { '#version': 'version', '#review': 'review' };
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: condition,
        UpdateExpression: rejecting
          ? 'SET invoiceMismatch = :mismatch, rejectedBy = :actor, rejectedAt = :at, rejectOperationId = :op, #version = :next'
          : 'SET invoiceMismatch = :mismatch, #version = :next',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':mismatch': input.mismatch,
          ':next': input.version + 1,
          ':pending': 'pending',
          ...(rejecting
            ? {
                ':now': input.now,
                ':actor': input.actorId,
                ':at': input.now,
                ':op': `reject-${input.mismatch.invoiceId}`,
              }
            : {}),
        }),
      }),
    );
    return true;
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (rejecting) return false;
    return sameMismatch(current?.invoiceMismatch, input.mismatch);
  }
}

export async function clearStoredInvoiceMismatch(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; version: number },
): Promise<boolean> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: '#version = :seen AND invoiceMismatch.#review = :pending',
        UpdateExpression: 'SET #version = :next REMOVE invoiceMismatch',
        ExpressionAttributeNames: { '#version': 'version', '#review': 'review' },
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':pending': 'pending',
          ':next': input.version + 1,
        }),
      }),
    );
    return true;
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    return current?.invoiceMismatch === undefined;
  }
}

function sameMismatch(
  stored: InvoiceMismatchState | undefined,
  requested: InvoiceMismatchState,
): boolean {
  return samePendingMismatch(stored, requested);
}

export async function claimStoredFirstInvoice(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    invoiceId: string;
    otherInvoiceId?: string;
    version: number;
  },
): Promise<'claimed' | 'same' | 'other'> {
  const otherSet = input.otherInvoiceId ? ', otherInvoiceId = :other' : '';
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND attribute_not_exists(firstInvoice) AND ' +
          '(attribute_not_exists(draftInvoiceId) OR draftInvoiceId = :draft)',
        UpdateExpression: `SET firstInvoice = :invoice, draftInvoiceId = :draft${otherSet}, version = :next`,
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':next': input.version + 1,
          ':invoice': input.invoice,
          ':draft': input.invoiceId,
          ...(input.otherInvoiceId ? { ':other': input.otherInvoiceId } : {}),
        }),
      }),
    );
    return 'claimed';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (
      current?.firstInvoice?.id === input.invoiceId &&
      (current.draftInvoiceId === undefined || current.draftInvoiceId === input.invoiceId)
    ) {
      return 'same';
    }
    if (current?.firstInvoice || current?.draftInvoiceId) return 'other';
    throw error;
  }
}

export async function confirmStoredHold(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    holdSnapshot?: ConversionRecord['holdSnapshot'];
    otherInvoiceId?: string;
    version: number;
  },
): Promise<boolean> {
  const invoice = { ...input.invoice, waitingForRelease: true };
  const snapshotSet = input.holdSnapshot ? ', holdSnapshot = :snapshot' : '';
  const otherSet = input.otherInvoiceId ? ', otherInvoiceId = :other' : '';
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression: input.holdSnapshot
          ? 'version = :seen AND firstInvoice.id = :id AND (attribute_not_exists(holdSnapshot.snapshotDigest) OR holdSnapshot.snapshotDigest = :digest)'
          : 'version = :seen AND firstInvoice.id = :id',
        UpdateExpression: `SET firstInvoice = :invoice, invoiceHeld = :held, awaitingCycle = :waiting${snapshotSet}${otherSet}, version = :next`,
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':id': invoice.id,
          ':invoice': invoice,
          ':held': true,
          ':waiting': false,
          ':next': input.version + 1,
          ...(input.holdSnapshot
            ? { ':snapshot': input.holdSnapshot, ':digest': input.holdSnapshot.snapshotDigest }
            : {}),
          ...(input.otherInvoiceId ? { ':other': input.otherInvoiceId } : {}),
        }),
      }),
    );
    return true;
  } catch (error) {
    if (!isConditional(error)) throw error;
    const current = await readRecord(client, tableName, input.orgId, input.conversionId);
    return Boolean(
      current && input.holdSnapshot && sameHoldEvidence(current, invoice, input.holdSnapshot),
    );
  }
}

export async function beginStoredRelease(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    now: Date;
    evidence?: HoldReadBack;
    /** The fresh invoice now matches the approved first invoice, so the old mismatch snapshot is stale. */
    matchesApproved?: boolean;
    reviewed?: {
      invoiceId: string;
      amountCents: string;
      currency: string;
      lineFingerprint: string;
      snapshotDigest: string;
    };
  },
): Promise<'claimed' | 'already' | 'unavailable'> {
  const current = await readRecord(client, tableName, input.orgId, input.conversionId);
  if (!current) return 'unavailable';
  if (current.releasedAt) return 'already';
  if (!releaseReady(current, input.evidence, input.reviewed, input.matchesApproved)) {
    return 'unavailable';
  }
  if (input.reviewed && !reviewedStillPending(current, input.reviewed)) return 'unavailable';
  const until = new Date(input.now.getTime() + 2 * 60 * 1000).toISOString();
  const operationId = releaseOperation(current);
  const reviewCondition = input.reviewed
    ? ' AND invoiceMismatch.#review = :pendingReview AND invoiceMismatch.invoiceId = :reviewedInvoice AND invoiceMismatch.amountCents = :reviewedAmount AND invoiceMismatch.currency = :reviewedCurrency AND invoiceMismatch.lineFingerprint = :reviewedFingerprint AND invoiceMismatch.snapshotDigest = :reviewedDigest'
    : '';
  const notRejected =
    ' AND (attribute_not_exists(invoiceMismatch) OR invoiceMismatch.#review <> :rejectedReview)';
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND #state = :succeeded AND attribute_not_exists(releasedAt) AND ' +
          '(attribute_not_exists(releasingUntil) OR releasingUntil < :now)' +
          notRejected +
          reviewCondition,
        UpdateExpression:
          'SET releasingBy = :actor, releasingUntil = :until, releaseOperationId = :op, version = :next',
        ExpressionAttributeNames: {
          '#state': 'state',
          '#review': 'review',
        },
        ExpressionAttributeValues: marshall({
          ':seen': current.version,
          ':succeeded': 'succeeded',
          ':now': input.now.toISOString(),
          ':actor': input.actorId,
          ':until': until,
          ':op': operationId,
          ':next': current.version + 1,
          ':rejectedReview': 'rejected',
          ...(input.reviewed
            ? {
                ':pendingReview': 'pending',
                ':reviewedInvoice': input.reviewed.invoiceId,
                ':reviewedAmount': input.reviewed.amountCents,
                ':reviewedCurrency': input.reviewed.currency,
                ':reviewedFingerprint': input.reviewed.lineFingerprint,
                ':reviewedDigest': input.reviewed.snapshotDigest,
              }
            : {}),
        }),
      }),
    );
    return 'claimed';
  } catch (error) {
    if (!isConditional(error)) throw error;
    const again = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (again?.releasedAt) return 'already';
    return 'unavailable';
  }
}

export async function finishStoredRelease(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    at: string;
    invoice: StoredInvoice;
    version: number;
    operationId: string;
    invoiceMismatch?: InvoiceMismatchState;
  },
): Promise<boolean> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND attribute_not_exists(releasedAt) AND releasingBy = :actor AND releaseOperationId = :op',
        UpdateExpression:
          'SET firstInvoice = :invoice, releasedBy = :actor, releasedAt = :at, version = :next' +
          (input.invoiceMismatch ? ', invoiceMismatch = :mismatch' : '') +
          ' REMOVE releasingBy, releasingUntil',
        ExpressionAttributeValues: marshall(
          {
            ':seen': input.version,
            ':actor': input.actorId,
            ':at': input.at,
            ':invoice': input.invoice,
            ':op': input.operationId,
            ':next': input.version + 1,
            ...(input.invoiceMismatch ? { ':mismatch': input.invoiceMismatch } : {}),
          },
          { removeUndefinedValues: true },
        ),
      }),
    );
    return true;
  } catch (error) {
    if (isConditional(error)) return false;
    throw error;
  }
}

export async function markStoredReleasePayment(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    version: number;
    keepOperation: boolean;
    keepClaim?: boolean;
  },
): Promise<void> {
  const fields = [
    ...(input.keepClaim ? [] : ['releasingBy', 'releasingUntil']),
    ...(input.keepOperation ? [] : ['releaseOperationId']),
  ];
  const remove = fields.length > 0 ? `REMOVE ${fields.join(', ')}` : '';
  await client.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: marshall(recordKey(input.orgId, input.conversionId)),
      ConditionExpression: 'version = :seen AND attribute_not_exists(releasedAt)',
      UpdateExpression: `SET firstInvoice = :invoice, version = :next ${remove}`,
      ExpressionAttributeValues: marshall({
        ':seen': input.version,
        ':invoice': input.invoice,
        ':next': input.version + 1,
      }),
    }),
  );
}

export async function clearStoredReleaseClaim(
  client: DynamoDBClient,
  tableName: string,
  input: { orgId: string; conversionId: string; actorId: string; version: number },
): Promise<void> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall(recordKey(input.orgId, input.conversionId)),
        ConditionExpression:
          'version = :seen AND releasingBy = :actor AND attribute_not_exists(releasedAt)',
        UpdateExpression: 'SET version = :next REMOVE releasingBy, releasingUntil',
        ExpressionAttributeValues: marshall({
          ':seen': input.version,
          ':actor': input.actorId,
          ':next': input.version + 1,
        }),
      }),
    );
  } catch (error) {
    if (isConditional(error)) return;
    throw error;
  }
}

function releaseOperation(record: ConversionRecord): string {
  // A finished decline, with the claim already cleared, starts a new pay.
  // A decline that crashed while the claim was still open keeps this id.
  if (record.releaseOperationId) {
    const declined = record.firstInvoice?.paymentStatus === 'unpaid';
    if (!declined || record.releasingBy) return record.releaseOperationId;
  }
  return `rel_${record.conversionId}_${record.version}`;
}

function releaseReady(
  record: ConversionRecord,
  evidence: HoldReadBack | undefined,
  reviewed: { invoiceId: string; amountCents: string; snapshotDigest: string } | undefined,
  matchesApproved: boolean | undefined,
): boolean {
  if (!evidence || record.invoiceMismatch?.review === 'rejected') return false;
  if (record.state !== 'succeeded' || !record.firstInvoice || !record.holdSnapshot) return false;
  if (sameHoldEvidence(record, record.firstInvoice, evidence)) return true;
  if (matchesApproved === true && evidence.invoiceId === record.firstInvoice.id) return true;
  if (!reviewed) return false;
  return (
    evidence.invoiceId === reviewed.invoiceId &&
    evidence.amountCents === reviewed.amountCents &&
    evidence.snapshotDigest === reviewed.snapshotDigest
  );
}

function reviewedStillPending(
  record: ConversionRecord,
  reviewed: {
    invoiceId: string;
    amountCents: string;
    currency: string;
    lineFingerprint: string;
    snapshotDigest: string;
  },
): boolean {
  const mismatch = record.invoiceMismatch;
  return (
    mismatch?.review === 'pending' &&
    mismatch.invoiceId === reviewed.invoiceId &&
    mismatch.amountCents === reviewed.amountCents &&
    mismatch.currency === reviewed.currency &&
    mismatch.lineFingerprint === reviewed.lineFingerprint &&
    mismatch.snapshotDigest === reviewed.snapshotDigest
  );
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
