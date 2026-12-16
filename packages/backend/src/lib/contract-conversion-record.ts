// The conversion record and the one-open-conversion lease, both on the billing table.
//
// A second preview for an org that still has a preview refreshes that record.
// Applying or failed blocks a new one until this one finishes or is closed.
// The apply lock is the status condition: only one update from previewed wins.

import { GetItemCommand, UpdateItemCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';

import {
  beginStoredRelease,
  claimStoredFirstInvoice,
  confirmStoredHold,
  clearStoredInvoiceMismatch,
  clearStoredReleaseClaim,
  finishStoredRelease,
  markStoredReleasePayment,
  noteStoredInvoiceMismatch,
  rememberStoredDraft,
  rememberStoredFeeItem,
} from './contract-conversion-record-release.ts';
import { awaitingCycleWrite, claimRecord } from './contract-conversion-record-claim.ts';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import type { HoldReadBack } from './contract-conversion-hold-snapshot.ts';
import type { PreviewMaterial } from './contract-conversion-material.ts';
import { writeAudit, type ConversionAudit } from './contract-conversion-record-audit.ts';
import { writePreviewRecord } from './contract-conversion-record-preview.ts';

export type { ConversionAudit };

export type ConversionState =
  | 'previewed'
  | 'applying'
  | 'succeeded'
  | 'failed'
  | 'closed'
  | 'abandoned'
  | 'superseded';

export type { HoldReadBack } from './contract-conversion-hold-snapshot.ts';

export interface StoredInvoice {
  id: string;
  amountCents: string;
  currency: string;
  dueDate: string | null;
  lines: { description: string; amountCents: string }[];
  waitingForRelease: boolean;
  /** The amount release checked, in cents. Set when the invoice is released. */
  releasedAmountCents?: string;
  /** Set once a card invoice is paid, or an emailed invoice is sent. */
  paymentStatus?: string;
  sentAt?: string;
  releasedBy?: string;
  releasedAt?: string;
}

/** A held first invoice that is not the approved one, until an approver decides. */
export interface InvoiceMismatchState {
  invoiceId: string;
  amountCents: string;
  approvedAmountCents: string;
  currency: string;
  reason: string;
  review: 'pending' | 'rejected' | 'released';
  /** The invoice that was compared, so a later event cannot shrink the snapshot. */
  dueDate?: string | null;
  lines?: { description: string; amountCents: string }[];
  lineFingerprint?: string;
  /** Price, item, period, and amount for each line, plus currency and due date. */
  snapshotDigest?: string;
}

export interface ConversionRecord {
  orgId: string;
  conversionId: string;
  state: ConversionState;
  attempt: number;
  previewHash: string;
  previewExpiresAt: string;
  material: PreviewMaterial;
  requesterId: string;
  approverId?: string;
  /** Increments on each conditional write of this record. */
  version: number;
  releasedBy?: string;
  releasedAt?: string;
  closedBy?: string;
  closedAt?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  completedSteps: string[];
  lastFailedStep?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  anythingWritten: boolean;
  safeToClose: boolean;
  outcomeUncertain: boolean;
  /** While this is in the future, a second apply of the same attempt waits. */
  applyExpiresAt?: string;
  stripeSubscriptionId?: string;
  /** The draft this conversion created or claimed, stored before its fee line is added. */
  draftInvoiceId?: string;
  /** The licensed price and item the fee line has to match. */
  feePriceId?: string;
  feeSubscriptionItemId?: string;
  /** The invoice item created for a stub fee. The stub line matches this id. */
  feeInvoiceItemId?: string;
  /** True only after a read-back shows the held draft has auto_advance false. */
  invoiceHeld?: boolean;
  /** Create mode is waiting for Stripe's cycle invoice. The hold runs while apply is off. */
  awaitingCycle?: boolean;
  /** Set only when the conversion is closed, so status can finish a dashboard row. */
  closeDisposition?: 'nothing_applied' | 'cleaned_up';
  /** The operation id stored with the terminal state. A retry proves this one. */
  terminalOperationId?: string;
  /** Stored before an emailed invoice is sent, so a retry uses the same Stripe key. */
  emailSendOperationId?: string;
  /** prepared, then uncertain while Stripe is asked, then confirmed once sentAt is stored. */
  emailSendState?: 'prepared' | 'uncertain' | 'confirmed';
  /** When the send was prepared. An uncertain send outside 24 hours has to be reconciled. */
  emailSendPreparedAt?: string;
  /** The invoice read back after the hold, including paged lines. */
  holdSnapshot?: HoldReadBack;
  rejectedBy?: string;
  rejectedAt?: string;
  rejectOperationId?: string;
  /** The metered price and item a zero usage line has to match. */
  meteredPriceId?: string;
  meteredSubscriptionItemId?: string;
  firstInvoice?: StoredInvoice;
  /** Set when a held invoice does not match. Ordinary release stays refused. */
  invoiceMismatch?: InvoiceMismatchState;
  wouldMeter?: boolean;
  meterSkipReason?: string;
  /** The Checkout setup session a click just created. */
  cardSetupSessionId?: string;
  /** Every setup session this conversion created. A completion of any of them can save the card. */
  cardSetupSessionIds?: string[];
  /** The card this conversion's own setup session saved. */
  cardPaymentMethodId?: string;
  /** The customer default written by set_customer_card. Later reads must equal it. */
  provenCardPaymentMethodId?: string;
  /** Written before that customer update, so a lost step can be recovered. */
  cardSetIntentId?: string;
  /** An unrelated draft seen when the cycle was held. The worker alerts this id. */
  otherInvoiceId?: string;
  /** The residual stored with resolve. A replay returns this and does not read Stripe. */
  resolveResidual?: {
    billingMode: string | null;
    subscriptionStatus: string | null;
    subscriptionId: string | null;
    stripeCustomerId: string | null;
    liveStatus: string | null;
    liveBillingMode: string | null;
    blocksNewCreate: boolean;
    rowMatchesLiveSubscription: boolean;
    note: string;
  };
  /** The full resolve response. A replay returns this and does not read Stripe. */
  resolveResult?: {
    ok: true;
    action: 'resolve';
    state: 'abandoned' | 'superseded';
    attempt: number;
    stripeSubscriptionId: string | null;
    residual: NonNullable<ConversionRecord['resolveResidual']>;
  };
  emailSendUncertainAt?: string;
  emailSendConfirmedAt?: string;
  /** Set while a release is in progress, so a second release waits. */
  releasingBy?: string;
  releasingUntil?: string;
  /** Kept when a decline crashes before the claim is cleared. A finished decline starts a new one. */
  releaseOperationId?: string;
  handedOffTo?: string;
  handedOffAt?: string;
  /** Status of the new subscription when verify read it. */
  targetStripeStatus?: string;
}

export interface ConversionStore {
  get(orgId: string, conversionId: string): Promise<ConversionRecord | undefined>;
  openFor(orgId: string): Promise<ConversionRecord | undefined>;
  putPreview(record: ConversionRecord): Promise<void>;
  save(record: ConversionRecord): Promise<void>;
  /** Moves previewed or a failed attempt into applying. False when someone else won. */
  claim(input: {
    orgId: string;
    conversionId: string;
    attempt: number;
    approverId: string;
    now: Date;
    version: number;
    previewHash: string;
    /** A same-attempt reclaim of an expired apply. The success path clears it. */
    markUncertain?: boolean;
  }): Promise<boolean>;
  /** Drops this conversion's lease. A different conversion's lease is left alone. */
  release(orgId: string, conversionId: string): Promise<void>;
  /** Stores the draft id before a fee line is added. `other` is a different draft. */
  rememberDraft(input: {
    orgId: string;
    conversionId: string;
    invoiceId: string;
    version: number;
  }): Promise<'saved' | 'same' | 'other' | 'lost'>;
  /** Stores the fee invoice item id as soon as Stripe returns it. */
  rememberFeeItem(input: {
    orgId: string;
    conversionId: string;
    itemId: string;
    version: number;
  }): Promise<boolean>;
  /** Drops a pending mismatch after a later compare matches the approved invoice. */
  clearInvoiceMismatch(input: {
    orgId: string;
    conversionId: string;
    version: number;
  }): Promise<boolean>;
  /** Stores a mismatch on the held invoice. A conditional miss is re-read. */
  noteInvoiceMismatch(input: {
    orgId: string;
    conversionId: string;
    mismatch: InvoiceMismatchState;
    version: number;
    now?: string;
    actorId?: string;
  }): Promise<boolean>;
  /** Records the first invoice once. `other` means a different invoice already won. */
  claimFirstInvoice(input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    invoiceId: string;
    otherInvoiceId?: string;
    version: number;
  }): Promise<'claimed' | 'same' | 'other'>;
  /** Marks the claimed invoice held after Stripe read back auto_advance false. */
  confirmHold(input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    holdSnapshot?: HoldReadBack;
    otherInvoiceId?: string;
    version: number;
  }): Promise<boolean>;
  /** One release at a time. `already` keeps the original actor. */
  beginRelease(input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    now: Date;
    /** A fresh read of the held invoice. The stored snapshot is not evidence of itself. */
    evidence?: HoldReadBack;
    /** The fresh invoice matches the approved first invoice. */
    matchesApproved?: boolean;
    /** When set, the claim requires this pending mismatch, so reject cannot win too. */
    reviewed?: {
      invoiceId: string;
      amountCents: string;
      currency: string;
      lineFingerprint: string;
      snapshotDigest: string;
    };
  }): Promise<'claimed' | 'already' | 'unavailable'>;
  finishRelease(input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    at: string;
    invoice: StoredInvoice;
    version: number;
    operationId: string;
    invoiceMismatch?: InvoiceMismatchState;
  }): Promise<boolean>;
  /** Records an unpaid or uncertain collection without marking the invoice released. */
  markReleasePayment(input: {
    orgId: string;
    conversionId: string;
    invoice: StoredInvoice;
    version: number;
    keepOperation: boolean;
    /** Leave the release claim in place. The caller clears it after the write. */
    keepClaim?: boolean;
  }): Promise<void>;
  /** Drops an in-flight release claim after the attempt stops short of release. */
  clearReleaseClaim(input: {
    orgId: string;
    conversionId: string;
    actorId: string;
    version: number;
  }): Promise<void>;
  /** Remembers the latest Checkout session. False when the conversion is not open. */
  noteCardSetupSession(input: {
    orgId: string;
    conversionId: string;
    sessionId: string;
    previewHash: string;
    now: Date;
  }): Promise<boolean>;
  /** Append-only. A second write of the same audit item is the retry, not a change. */
  recordAudit(item: ConversionAudit): Promise<void>;
  /** Records the card from a session this conversion created. False when the card is already recorded. */
  noteCardReady(input: {
    orgId: string;
    conversionId: string;
    sessionId: string;
    paymentMethodId: string;
    previewHash: string;
    now: Date;
  }): Promise<boolean>;
}

export function conversionStore(client: DynamoDBClient, tableName: string): ConversionStore {
  return {
    get: (orgId, conversionId) => readRecord(client, tableName, orgId, conversionId),
    openFor: (orgId) => readOpen(client, tableName, orgId),
    putPreview: (record) => writePreviewRecord(client, tableName, record),
    save: (record) => writeRecord(client, tableName, record),
    claim: (input) => claimRecord(client, tableName, input),
    release: (orgId, conversionId) => releaseLease(client, tableName, orgId, conversionId),
    rememberDraft: (input) => rememberStoredDraft(client, tableName, input),
    rememberFeeItem: (input) => rememberStoredFeeItem(client, tableName, input),
    noteInvoiceMismatch: (input) => noteStoredInvoiceMismatch(client, tableName, input),
    clearInvoiceMismatch: (input) => clearStoredInvoiceMismatch(client, tableName, input),
    claimFirstInvoice: (input) => claimStoredFirstInvoice(client, tableName, input),
    confirmHold: (input) => confirmStoredHold(client, tableName, input),
    beginRelease: (input) => beginStoredRelease(client, tableName, input),
    finishRelease: (input) => finishStoredRelease(client, tableName, input),
    markReleasePayment: (input) => markStoredReleasePayment(client, tableName, input),
    clearReleaseClaim: (input) => clearStoredReleaseClaim(client, tableName, input),
    noteCardSetupSession: (input) => noteSession(client, tableName, input),
    noteCardReady: (input) => noteReady(client, tableName, input),
    recordAudit: (item) => writeAudit(client, tableName, item),
  };
}

const LEASE = 'CONTRACT_CONVERSION_LEASE';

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
  return recordWithoutKeys(unmarshall(response.Item));
}

async function readOpen(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
): Promise<ConversionRecord | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  const lease = unmarshall(response.Item) as { conversionId?: string };
  if (!lease.conversionId) return undefined;
  const record = await readRecord(client, tableName, orgId, lease.conversionId);
  if (!record) return undefined;
  if (isTerminalState(record.state)) {
    await releaseLease(client, tableName, orgId, record.conversionId);
    return undefined;
  }
  return record;
}

const CARD_FIELDS = new Set(['cardSetupSessionId', 'cardSetupSessionIds', 'cardPaymentMethodId']);
// The hold writers own these. A later save of the apply record must not replace them.
const HOLD_RESULT_FIELDS = new Set([
  'firstInvoice',
  'invoiceHeld',
  'awaitingCycle',
  'holdSnapshot',
  'otherInvoiceId',
  'resolveResidual',
  'feeInvoiceItemId',
]);
const FAILURE_FIELDS = ['lastFailedStep', 'lastErrorCode', 'lastErrorMessage'] as const;
const KEY_FIELDS = new Set(['pk', 'sk']);

const TERMINAL_STATES = new Set<ConversionState>([
  'succeeded',
  'closed',
  'abandoned',
  'superseded',
]);

export function isTerminalState(state: ConversionState): boolean {
  return TERMINAL_STATES.has(state);
}

function recordWithoutKeys(item: Record<string, unknown>): ConversionRecord {
  const record = { ...item };
  delete record.pk;
  delete record.sk;
  return record as unknown as ConversionRecord;
}

async function writeRecord(
  client: DynamoDBClient,
  tableName: string,
  record: ConversionRecord,
): Promise<void> {
  const seen = record.version;
  const next = seen + 1;
  const names: Record<string, string> = { '#version': 'version' };
  const values: Record<string, unknown> = { ':seen': seen, ':version': next };
  const sets = ['#version = :version'];
  for (const [key, value] of Object.entries(record)) {
    if (
      CARD_FIELDS.has(key) ||
      KEY_FIELDS.has(key) ||
      HOLD_RESULT_FIELDS.has(key) ||
      key === 'version' ||
      key === 'invoiceMismatch' ||
      value === undefined
    ) {
      continue;
    }
    names[`#${key}`] = key;
    values[`:${key}`] = value;
    sets.push(`#${key} = :${key}`);
  }
  const stale =
    record.state === 'succeeded' ? FAILURE_FIELDS.filter((key) => record[key] === undefined) : [];
  const removed = stale;
  const remove = removed.length > 0 ? ` REMOVE ${removed.join(', ')}` : '';
  const waitingGuard = awaitingCycleWrite({
    awaitingCycle: record.awaitingCycle,
    invoiceHeld: record.invoiceHeld,
    names,
    values,
    sets,
  });
  await client.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: marshall(recordKey(record.orgId, record.conversionId)),
      UpdateExpression: `SET ${sets.join(', ')}${remove}`,
      ConditionExpression: `#version = :seen${waitingGuard}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: marshall(values, { removeUndefinedValues: true }),
    }),
  );
  record.version = next;
}

async function releaseLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
  conversionId: string,
): Promise<void> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
        ConditionExpression: 'conversionId = :id',
        UpdateExpression: 'SET conversionId = :none',
        ExpressionAttributeValues: marshall({ ':id': conversionId, ':none': '' }),
      }),
    );
  } catch (error) {
    if (isConditional(error)) return;
    throw error;
  }
}

const OPEN_CONVERSION = '#state IN (:previewed, :applying, :failed)';

async function noteSession(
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

async function noteReady(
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

function isConditional(error: unknown): boolean {
  return named(error, 'ConditionalCheckFailedException');
}

function named(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name;
}
