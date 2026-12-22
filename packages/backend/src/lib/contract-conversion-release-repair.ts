// A rejected or released conversion writes its audit again when the record
// already shows that outcome. The record write and the audit can then be retried.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  holdReadBack,
  loadInvoiceLines,
  pendingMismatchState,
} from './contract-conversion-invoice-match.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function repairRejected(
  record: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'reject'; invoiceId: string }> {
  const mismatch = record.invoiceMismatch;
  if (!mismatch) {
    refuseConversion('invoice_not_held', 'This conversion has no held invoice to reject.');
  }
  if (mismatch.review === 'rejected') assertStoredRejectProof(record, mismatch.invoiceId);
  await writeRejectedAudit(record, actorId, mismatch.invoiceId, deps);
  return { ok: true, action: 'reject', invoiceId: mismatch.invoiceId };
}

function assertStoredRejectProof(record: ConversionRecord, invoiceId: string): void {
  const digest = record.invoiceMismatch?.snapshotDigest;
  const expected = digest ? rejectOperationId(invoiceId, digest) : undefined;
  if (
    !record.rejectedBy ||
    !record.rejectedAt ||
    !expected ||
    record.rejectOperationId !== expected
  ) {
    refuseConversion('release_not_ready', 'The recorded rejection cannot be proven.');
  }
}

export async function writeRejectedAudit(
  record: ConversionRecord,
  actorId: string,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const actor = record.rejectedBy ?? actorId;
  const at = record.rejectedAt ?? deps.now.toISOString();
  const operationId =
    record.rejectOperationId ??
    rejectOperationId(invoiceId, record.invoiceMismatch?.snapshotDigest);
  if (!record.rejectedBy || !record.rejectedAt || !record.rejectOperationId) {
    refuseConversion('release_not_ready', 'The recorded rejection cannot be proven.');
  }
  await writeAudit(record, deps, {
    kind: 'release',
    actorId: actor,
    at,
    outcome: 'rejected',
    attempt: record.attempt,
    operationId,
  });
}

export function isClearFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'releaseClaimClearFailed' in error &&
    error.releaseClaimClearFailed === true
  );
}

export async function repairReleaseAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  const released =
    Boolean(fresh?.releasedAt) ||
    Boolean(fresh?.firstInvoice?.releasedAt) ||
    fresh?.invoiceMismatch?.review === 'released';
  if (!fresh || !released) return;
  if (!fresh.releaseOperationId || !fresh.releasedBy || !fresh.releasedAt) {
    refuseConversion('release_not_ready', 'The recorded release cannot be proven.');
  }
  await writeAudit(fresh, deps, {
    kind: 'release',
    actorId: fresh.releasedBy,
    at: fresh.releasedAt,
    outcome: 'released',
    attempt: fresh.attempt,
    operationId: followupOperationId(fresh, fresh.releaseOperationId),
  });
}

export function followupOperationId(record: ConversionRecord, base: string): string {
  const digest =
    record.invoiceMismatch?.snapshotDigest ?? record.approvedCorrection?.snapshotDigest;
  return digest ? `${base}-${digest}` : base;
}

export async function requireReviewedDigest(
  record: ConversionRecord,
  reviewedDigest: string | undefined,
  deps: ContractConversionDeps,
): Promise<void> {
  const mismatch = record.invoiceMismatch;
  if (!reviewedDigest) {
    refuseConversion(
      'invalid_input',
      'A review needs the digest of the invoice that was reviewed.',
    );
  }
  if (!mismatch || mismatch.review !== 'pending') {
    if (mismatch?.snapshotDigest && reviewedDigest !== mismatch.snapshotDigest) {
      refuseConversion(
        'review_changed',
        'The review no longer matches the invoice. Review the current invoice before releasing it.',
      );
    }
    return;
  }
  const live = await deps.stripe.invoices.retrieve(mismatch.invoiceId);
  if (live.id !== mismatch.invoiceId) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  const lines = await loadInvoiceLines(live, deps);
  const pending = pendingMismatchState(live, record, lines, mismatch.reason);
  if (!sameReviewEvidence(mismatch, pending, live.status)) {
    await refreshPendingReview(record, mismatch, live, deps);
  }
  const storedDigest = record.invoiceMismatch?.snapshotDigest ?? mismatch.snapshotDigest;
  if (reviewedDigest !== storedDigest || reviewedDigest !== pending.snapshotDigest) {
    refuseConversion(
      'review_changed',
      'The review no longer matches the invoice. Review the current invoice before releasing it.',
    );
  }
}

export async function rejectStoredMismatch(
  record: ConversionRecord,
  input: {
    actor: { id: string };
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'reject';
  invoiceId: string;
  actorId?: string;
  at?: string;
  operationId?: string;
}> {
  const mismatch = record.invoiceMismatch;
  if (!mismatch) {
    refuseConversion('invoice_not_held', 'This conversion has no held invoice to reject.');
  }
  if (input.invoiceId !== mismatch.invoiceId) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  await requireReviewedDigest(record, input.reviewedDigest, deps);
  await assertRejectReconciled(record, mismatch.invoiceId, deps);
  if (input.reviewedAmountCents !== (record.invoiceMismatch ?? mismatch).amountCents) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  const actorId = input.actor.id;
  const at = deps.now.toISOString();
  const rejected = { ...mismatch, review: 'rejected' as const };
  const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: rejected,
    version: record.version,
    now: at,
    actorId,
  });
  if (!noted) return lostReject(record, deps);
  record.rejectedBy = actorId;
  record.rejectedAt = at;
  record.rejectOperationId = rejectOperationId(mismatch.invoiceId, mismatch.snapshotDigest);
  record.invoiceMismatch = rejected;
  record.version += 1;
  await writeRejectedAudit(record, actorId, mismatch.invoiceId, deps);
  return {
    ok: true,
    action: 'reject',
    invoiceId: mismatch.invoiceId,
    operationId: record.rejectOperationId,
  };
}

async function refreshPendingReview(
  record: ConversionRecord,
  mismatch: NonNullable<ConversionRecord['invoiceMismatch']>,
  live: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<void> {
  const lines = await loadInvoiceLines(live, deps);
  const pending = pendingMismatchState(live, record, lines, mismatch.reason);
  if (sameReviewEvidence(mismatch, pending, live.status)) return;
  const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: pending,
    version: record.version,
  });
  if (!noted) {
    const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
      record.orgId,
      record.conversionId,
    );
    const stored = fresh?.invoiceMismatch;
    if (
      stored?.review !== 'pending' ||
      stored.amountCents !== pending.amountCents ||
      stored.invoiceId !== pending.invoiceId ||
      stored.snapshotDigest !== pending.snapshotDigest
    ) {
      refuseConversion(
        'release_not_ready',
        'The invoice review changed before it could be refreshed.',
      );
    }
  } else {
    record.invoiceMismatch = pending;
    record.version += 1;
  }
  refuseConversion(
    'review_refreshed',
    'The invoice changed. Review the current invoice before releasing it.',
  );
}

function sameReviewEvidence(
  stored: NonNullable<ConversionRecord['invoiceMismatch']>,
  pending: NonNullable<ConversionRecord['invoiceMismatch']>,
  liveStatus: string | null | undefined,
): boolean {
  // Finalize sets due_date. A review of the draft does not have to be repeated.
  const dueAgrees =
    liveStatus && liveStatus !== 'draft'
      ? true
      : (stored.dueDate ?? null) === (pending.dueDate ?? null);
  return (
    stored.amountCents === pending.amountCents &&
    stored.currency === pending.currency &&
    dueAgrees &&
    stored.lineFingerprint === pending.lineFingerprint &&
    stored.snapshotDigest === pending.snapshotDigest &&
    JSON.stringify(stored.lines ?? []) === JSON.stringify(pending.lines ?? [])
  );
}

export function rejectOperationId(invoiceId: string, digest: string | undefined): string {
  return digest ? `reject-${invoiceId}-${digest}` : `reject-${invoiceId}`;
}

async function assertRejectReconciled(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.releasedAt) return;
  const live = await deps.stripe.invoices.retrieve(invoiceId);
  const lines = await loadInvoiceLines(live, deps);
  const reviewedDigest = record.invoiceMismatch?.snapshotDigest;
  if (reviewedDigest && holdReadBack(live, lines).snapshotDigest !== reviewedDigest) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  const paid = live.status === 'paid';
  const sent =
    Boolean(record.firstInvoice?.sentAt) ||
    record.emailSendState === 'confirmed' ||
    record.emailSendState === 'uncertain';
  const now = (deps.clock?.() ?? deps.now).toISOString();
  const leaseOpen = typeof record.releasingUntil === 'string' && record.releasingUntil >= now;
  const openRelease = Boolean(record.releasingBy) && leaseOpen;
  const unresolved = record.firstInvoice?.paymentStatus === 'uncertain';
  if (paid || sent || openRelease || unresolved) {
    refuseConversion(
      'release_not_ready',
      'Reconcile the paid or sent invoice before rejecting it.',
    );
  }
}

async function lostReject(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'reject';
  invoiceId: string;
  actorId: string;
  at: string;
  operationId: string;
}> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  const mismatch = fresh?.invoiceMismatch;
  if (
    fresh &&
    mismatch?.review === 'rejected' &&
    fresh.rejectedBy &&
    fresh.rejectedAt &&
    fresh.rejectOperationId
  ) {
    await writeRejectedAudit(fresh, fresh.rejectedBy, mismatch.invoiceId, deps);
    return {
      ok: true,
      action: 'reject',
      invoiceId: mismatch.invoiceId,
      actorId: fresh.rejectedBy,
      at: fresh.rejectedAt,
      operationId: fresh.rejectOperationId,
    };
  }
  refuseConversion('release_not_ready', 'The invoice review changed before it could be rejected.');
}

async function writeAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  event: {
    kind: 'release';
    actorId: string;
    at: string;
    outcome: string;
    attempt: number;
    operationId: string;
  },
): Promise<void> {
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    ...event,
  });
}
