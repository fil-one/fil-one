// A rejected or released conversion writes its audit again when the record
// already shows that outcome. The record write and the audit can then be retried.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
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
  await writeRejectedAudit(record, actorId, mismatch.invoiceId, deps);
  return { ok: true, action: 'reject', invoiceId: mismatch.invoiceId };
}

export async function writeRejectedAudit(
  record: ConversionRecord,
  actorId: string,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  await writeAudit(record, deps, {
    kind: 'release',
    actorId: record.rejectedBy ?? actorId,
    at: record.rejectedAt ?? deps.now.toISOString(),
    outcome: 'rejected',
    attempt: record.attempt,
    operationId: record.rejectOperationId ?? `reject-${invoiceId}`,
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
  if (!fresh?.releasedAt || !fresh.releaseOperationId || !fresh.releasedBy) return;
  await writeAudit(fresh, deps, {
    kind: 'release',
    actorId: fresh.releasedBy,
    at: fresh.releasedAt,
    outcome: 'released',
    attempt: fresh.attempt,
    operationId: fresh.releaseOperationId,
  });
}

export async function rejectStoredMismatch(
  record: ConversionRecord,
  input: { actor: { id: string }; invoiceId?: string; reviewedAmountCents?: string },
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
  const live = await deps.stripe.invoices.retrieve(mismatch.invoiceId);
  if (live.id !== mismatch.invoiceId) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  const liveAmount = String(live.amount_due ?? '');
  if (liveAmount !== mismatch.amountCents) {
    return refreshPendingReview(record, mismatch, liveAmount, deps);
  }
  if (input.reviewedAmountCents !== mismatch.amountCents) {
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
  record.rejectOperationId = `reject-${mismatch.invoiceId}`;
  record.invoiceMismatch = rejected;
  record.version += 1;
  await writeRejectedAudit(record, actorId, mismatch.invoiceId, deps);
  return { ok: true, action: 'reject', invoiceId: mismatch.invoiceId };
}

async function refreshPendingReview(
  record: ConversionRecord,
  mismatch: NonNullable<ConversionRecord['invoiceMismatch']>,
  liveAmount: string,
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'reject';
  invoiceId: string;
  review: 'pending';
  amountCents: string;
}> {
  const pending = { ...mismatch, review: 'pending' as const, amountCents: liveAmount };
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
    if (
      fresh?.invoiceMismatch?.review === 'pending' &&
      fresh.invoiceMismatch.amountCents === liveAmount &&
      fresh.invoiceMismatch.invoiceId === mismatch.invoiceId
    ) {
      return {
        ok: true,
        action: 'reject',
        invoiceId: mismatch.invoiceId,
        review: 'pending',
        amountCents: liveAmount,
      };
    }
    refuseConversion(
      'release_not_ready',
      'The invoice review changed before it could be refreshed.',
    );
  }
  record.invoiceMismatch = pending;
  record.version += 1;
  return {
    ok: true,
    action: 'reject',
    invoiceId: mismatch.invoiceId,
    review: 'pending',
    amountCents: liveAmount,
  };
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
