// Release, hold, and handoff. Close lives in contract-conversion-close.ts.
//
// Release claims the record before it talks to Stripe, and a repeat keeps the
// first actor and time. An adopted first invoice is held before its lines are
// compared, and a mismatch stays held. A later invoice is left automatic.
// Close refuses while apply is running or anything may have been written.
// Handoff records who will finish a conversion that has written.

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { holdContractInvoice } from './contract-conversion-hold-invoice.ts';
import {
  isClearFailure,
  rejectStoredMismatch,
  repairRejected,
  repairReleaseAudit,
  requireReviewedDigest,
} from './contract-conversion-release-repair.ts';
import {
  holdReadBack,
  invoiceMatchesApproved,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { collectInvoiceForRelease, type ReviewedInvoice } from './contract-conversion-release.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

export { holdContractInvoice };

export async function releaseFirstInvoice(
  input: {
    orgId: string;
    backendConversionId: string;
    actor: ContractActorInput;
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
  deps: ContractConversionDeps,
): Promise<
  | { ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }
  | { ok: true; action: 'reject'; invoiceId: string }
> {
  assertReleaseAllowed(deps);
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  assertCardReleaseAllowed(record, deps);
  if (input.review && !input.reviewedDigest) {
    refuseConversion(
      'invalid_input',
      'A review needs the digest of the invoice that was reviewed.',
    );
  }
  const rejected = await decideMismatchReview(record, input, deps);
  if (rejected) return rejected;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const reviewed = reviewedBinding(record, input);
  const evidence = await releaseEvidence(record, deps);
  const matchesApproved =
    record.invoiceMismatch?.review === 'pending' && !input.review
      ? await pendingResolved(record, deps)
      : false;
  const begun = await store.beginRelease({
    orgId: record.orgId,
    conversionId: record.conversionId,
    actorId: input.actor.id,
    now: deps.now,
    ...(evidence ? { evidence } : {}),
    ...(matchesApproved ? { matchesApproved } : {}),
    ...(reviewed ? { reviewed } : {}),
  });
  if (begun === 'already') {
    await repairReleaseAudit(record, deps);
    const fresh = await store.get(record.orgId, record.conversionId);
    return releasedView(fresh ?? record);
  }
  if (begun !== 'claimed') {
    refuseConversion('release_not_ready', 'Release needs a succeeded apply and a waiting invoice.');
  }
  return finishClaimedRelease(record, input.actor.id, deps, reviewed);
}

async function releaseEvidence(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<ReturnType<typeof holdReadBack> | undefined> {
  if (!record.firstInvoice) return undefined;
  const invoice = await deps.stripe.invoices.retrieve(record.firstInvoice.id);
  const lines = await loadInvoiceLines(invoice, deps);
  return holdReadBack(invoice, lines);
}

async function pendingResolved(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<boolean> {
  const mismatch = record.invoiceMismatch;
  if (!mismatch) return false;
  if (
    mismatch.reason === 'stripe_already_invoiced' ||
    mismatch.reason === 'invoice_already_exists' ||
    mismatch.reason === 'adopted_invoice_ambiguous'
  ) {
    return false;
  }
  const invoice = await deps.stripe.invoices.retrieve(mismatch.invoiceId);
  const lines = await loadInvoiceLines(invoice, deps);
  return invoiceMatchesApproved(invoice, record, lines);
}

function reviewedBinding(
  record: ConversionRecord,
  input: {
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
): ReviewedInvoice | undefined {
  if (input.review !== 'release') return undefined;
  if (!input.invoiceId || !input.reviewedAmountCents) {
    refuseConversion(
      'invalid_input',
      'review release needs the invoice id and the reviewed amount.',
    );
  }
  const mismatch = record.invoiceMismatch;
  if (!mismatch?.currency || !mismatch.lineFingerprint || !mismatch.snapshotDigest) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
  return {
    invoiceId: input.invoiceId,
    amountCents: input.reviewedAmountCents,
    currency: mismatch.currency,
    lineFingerprint: mismatch.lineFingerprint,
    snapshotDigest: mismatch.snapshotDigest,
  };
}

async function decideMismatchReview(
  record: ConversionRecord,
  input: {
    actor: ContractActorInput;
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'reject'; invoiceId: string } | undefined> {
  const mismatch = record.invoiceMismatch;
  if (input.review === 'release' && (record.releasedAt || mismatch?.review === 'released')) {
    await repairReleaseAudit(record, deps);
    return undefined;
  }
  if (mismatch?.review === 'rejected') return rejectedReview(record, input, mismatch, deps);
  if (!mismatch || mismatch.review !== 'pending') {
    if (input.review) {
      refuseConversion('review_not_needed', 'This invoice is not waiting for a review.');
    }
    return undefined;
  }
  return pendingReview(record, input, mismatch, deps);
}

async function rejectedReview(
  record: ConversionRecord,
  input: {
    actor: ContractActorInput;
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
  mismatch: { invoiceId: string; amountCents: string },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'reject'; invoiceId: string }> {
  if (input.review !== 'reject') {
    refuseConversion(
      'invoice_rejected',
      'This invoice was rejected. Releasing it needs a new approval.',
    );
  }
  assertReviewedInvoice(input, mismatch);
  await requireReviewedDigest(record, input.reviewedDigest, deps);
  return repairRejected(record, input.actor.id, deps);
}

async function pendingReview(
  record: ConversionRecord,
  input: {
    actor: ContractActorInput;
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  },
  mismatch: { invoiceId: string; amountCents: string },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'reject'; invoiceId: string } | undefined> {
  if (input.review === 'reject') return rejectStoredMismatch(record, input, deps);
  if (input.review !== 'release') {
    if (await pendingResolved(record, deps)) return undefined;
    refuseConversion(
      'invoice_needs_review',
      'The held invoice does not match the approved first invoice. An approver has to release it after review or reject it.',
    );
  }
  assertReviewedInvoice(input, mismatch);
  await requireReviewedDigest(record, input.reviewedDigest, deps);
  return undefined;
}

function assertReviewedInvoice(
  input: { invoiceId?: string; reviewedAmountCents?: string },
  mismatch: { invoiceId: string; amountCents: string },
): void {
  if (
    input.invoiceId !== mismatch.invoiceId ||
    input.reviewedAmountCents !== mismatch.amountCents
  ) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
}

function assertReleaseAllowed(deps: ContractConversionDeps): void {
  if (!deps.applyEnabled) {
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  }
}

function assertCardReleaseAllowed(record: ConversionRecord, deps: ContractConversionDeps): void {
  if (
    record.material.terms.collectionMethod === 'charge_automatically' &&
    !deps.cardConversionEnabled
  ) {
    refuseConversion(
      'card_conversion_unproven',
      'Card contracts stay off until the first-invoice hold is proven.',
    );
  }
}

async function finishClaimedRelease(
  record: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const claimed = await store.get(record.orgId, record.conversionId);
  if (!claimed?.firstInvoice) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  try {
    return await finishCollectedRelease(claimed, actorId, deps, reviewed);
  } catch (error) {
    const paymentFailure =
      error instanceof ContractConversionRefused &&
      (error.code === 'invoice_unpaid' || error.code === 'invoice_payment_uncertain');
    const fresh = await store.get(claimed.orgId, claimed.conversionId);
    // A payment failure whose claim-clear crashed keeps the same pay. Any other
    // error, including a non-payment error after a prior decline, releases the claim.
    if (!paymentFailure && !isClearFailure(error)) {
      await store.clearReleaseClaim({
        orgId: claimed.orgId,
        conversionId: claimed.conversionId,
        actorId,
        version: fresh?.version ?? claimed.version,
      });
    }
    throw error;
  }
}

async function finishCollectedRelease(
  claimed: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const collected = await collectInvoiceForRelease(claimed, deps, { reviewed });
  if (!collected.ok) return refuseUncollected(claimed, collected.kind, deps);
  const at = deps.now.toISOString();
  const invoice = releasedInvoice(claimed, actorId, at, {
    status: collected.status,
    amountCents: reviewed?.amountCents ?? claimed.material.charges.firstInvoice.amountCents,
  });
  const operationId = claimed.releaseOperationId;
  if (!operationId) {
    refuseConversion('release_not_ready', 'Release has no operation id.');
  }
  const releasedMismatch = claimed.invoiceMismatch
    ? { ...claimed.invoiceMismatch, review: 'released' as const }
    : undefined;
  const finished = await store.finishRelease({
    orgId: claimed.orgId,
    conversionId: claimed.conversionId,
    actorId,
    at,
    invoice,
    version: claimed.version,
    operationId,
    ...(releasedMismatch ? { invoiceMismatch: releasedMismatch } : {}),
  });
  if (!finished) {
    await repairReleaseAudit(claimed, deps);
    return releaseRecordedBySomeoneElse(claimed, deps);
  }
  await writeAudit(claimed, deps, {
    kind: 'release',
    actorId,
    at,
    outcome: 'released',
    attempt: claimed.attempt,
    operationId,
    ...(claimed.approverId ? { approverId: claimed.approverId } : {}),
  });
  return { ok: true, action: 'release', invoiceId: invoice.id, waitingForRelease: false };
}

function releasedInvoice(
  record: ConversionRecord,
  actorId: string,
  at: string,
  outcome: { status: string | null; amountCents: string },
): StoredInvoice {
  const current = record.firstInvoice;
  if (!current) refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  return {
    ...current,
    waitingForRelease: false,
    releasedAmountCents: outcome.amountCents,
    ...(outcome.status ? { paymentStatus: outcome.status } : {}),
    ...(record.material.terms.collectionMethod === 'send_invoice' ? { sentAt: at } : {}),
    releasedBy: actorId,
    releasedAt: at,
  };
}

async function refuseUncollected(
  record: ConversionRecord,
  kind: 'unpaid' | 'uncertain',
  deps: ContractConversionDeps,
): Promise<never> {
  await recordUncollected(record, kind, deps);
  if (kind === 'unpaid') {
    refuseConversion(
      'invoice_unpaid',
      'The card invoice is not paid. It was not recorded as released.',
    );
  }
  refuseConversion(
    'invoice_payment_uncertain',
    'The invoice payment result is uncertain. It was not recorded as released.',
  );
}

async function releaseRecordedBySomeoneElse(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const again = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (again?.releasedAt) return releasedView(again);
  refuseConversion('release_not_ready', 'The release was recorded by someone else.');
}

export async function handoffContractConversion(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'handoff';
  state: ConversionRecord['state'];
  handedOffTo: string;
  lastFailedStep: string | null;
}> {
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (record.state === 'applying') {
    refuseConversion('conversion_in_progress', 'Apply is still running. Hand off after it stops.');
  }
  if (record.state !== 'failed') {
    refuseConversion('handoff_not_failed', 'Hand off only a failed conversion.');
  }
  if (!record.anythingWritten && !record.outcomeUncertain) {
    refuseConversion('handoff_not_needed', 'Nothing was written. Close this conversion instead.');
  }
  const at = deps.now.toISOString();
  record.handedOffTo = input.actor.id;
  record.handedOffAt = at;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  await store.save(record);
  await writeAudit(record, deps, {
    kind: 'handoff',
    actorId: input.actor.id,
    at,
    outcome: 'handed_off',
    attempt: record.attempt,
    approverId: input.actor.id,
    operationId: `handoff-${record.version}-${at}`,
  });
  return {
    ok: true,
    action: 'handoff',
    state: record.state,
    handedOffTo: input.actor.id,
    lastFailedStep: record.lastFailedStep ?? null,
  };
}

async function recordUncollected(
  record: ConversionRecord,
  kind: 'unpaid' | 'uncertain',
  deps: ContractConversionDeps,
): Promise<void> {
  if (!record.firstInvoice) return;
  const invoice: StoredInvoice = {
    ...record.firstInvoice,
    waitingForRelease: true,
    paymentStatus: kind,
  };
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const declined = kind === 'unpaid';
  await store.markReleasePayment({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice,
    version: record.version,
    keepOperation: true,
    keepClaim: declined,
  });
  record.version += 1;
  record.firstInvoice = invoice;
  if (declined) {
    try {
      await store.clearReleaseClaim({
        orgId: record.orgId,
        conversionId: record.conversionId,
        actorId: record.releasingBy ?? record.approverId ?? record.requesterId,
        version: record.version,
      });
    } catch (error) {
      if (error instanceof Error) throw Object.assign(error, { releaseClaimClearFailed: true });
      throw error;
    }
  }
  await writeAudit(record, deps, {
    kind: 'release',
    actorId: record.releasingBy ?? record.approverId ?? record.requesterId,
    at: deps.now.toISOString(),
    outcome: kind,
    attempt: record.attempt,
    operationId: record.releaseOperationId ?? `release-${kind}-${record.version}`,
  });
}

function releasedView(record: ConversionRecord): {
  ok: true;
  action: 'release';
  invoiceId: string;
  waitingForRelease: false;
} {
  if (!record.firstInvoice) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  return {
    ok: true,
    action: 'release',
    invoiceId: record.firstInvoice.id,
    waitingForRelease: false,
  };
}

async function requireRecord(
  orgId: string,
  conversionId: string,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  const record = await conversionStore(deps.dynamo, deps.billingTableName).get(orgId, conversionId);
  if (!record || record.orgId !== orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that id.');
  }
  return record;
}

async function writeAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  event: Pick<
    ConversionAudit,
    'kind' | 'actorId' | 'at' | 'outcome' | 'attempt' | 'operationId'
  > & {
    approverId?: string;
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
