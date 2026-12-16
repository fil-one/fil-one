// Whether a claimed release may pay or send.
//
// The confirmed hold, the waiting flag, the stored draft status, the invoice
// id, and auto-advance off are required on every path. A pending review may
// approve the current read. A stored correction may approve a read that no
// longer matches the original snapshot.

import { sameHoldEvidence, type HoldReadBack } from './contract-conversion-hold-snapshot.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

export function releaseReady(
  record: ConversionRecord,
  evidence: HoldReadBack | undefined,
  reviewed: { invoiceId: string; amountCents: string; snapshotDigest: string } | undefined,
): boolean {
  if (!evidence || record.invoiceMismatch?.review === 'rejected') return false;
  if (record.state !== 'succeeded' || !record.firstInvoice) return false;
  if (!confirmedHold(record, evidence)) return false;
  // A pending review is the decision. A stored correction does not answer it.
  if (record.invoiceMismatch?.review === 'pending') {
    if (!reviewed) return false;
    return (
      evidence.invoiceId === reviewed.invoiceId &&
      evidence.amountCents === reviewed.amountCents &&
      evidence.snapshotDigest === reviewed.snapshotDigest
    );
  }
  if (record.approvedCorrection && !correctionAgrees(evidence, record.approvedCorrection)) {
    return false;
  }
  if (record.approvedCorrection) return true;
  return sameHoldEvidence(record, record.firstInvoice, evidence);
}

function confirmedHold(record: ConversionRecord, evidence: HoldReadBack): boolean {
  const held = record.firstInvoice;
  const recorded = record.holdSnapshot;
  if (record.invoiceHeld !== true || held?.waitingForRelease !== true || !recorded) return false;
  if (recorded.status !== 'draft' || recorded.autoAdvance !== false) return false;
  if (evidence.autoAdvance !== false) return false;
  return evidence.invoiceId === held.id && recorded.invoiceId === held.id;
}

function correctionAgrees(
  evidence: HoldReadBack,
  correction: NonNullable<ConversionRecord['approvedCorrection']>,
): boolean {
  return (
    evidence.invoiceId === correction.invoiceId &&
    evidence.amountCents === correction.amountCents &&
    evidence.currency === correction.currency &&
    evidence.snapshotDigest === correction.snapshotDigest
  );
}

export function reviewedStillPending(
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
