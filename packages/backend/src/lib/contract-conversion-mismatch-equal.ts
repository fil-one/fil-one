// One comparison for a pending review that lost its conditional write.
//
// Amount alone is not the invoice. The due date, the line list, the line
// fingerprint, and the snapshot digest have to match as well.

import type { InvoiceMismatchState } from './contract-conversion-record.ts';

export function samePendingMismatch(
  stored: InvoiceMismatchState | undefined,
  requested: InvoiceMismatchState,
): boolean {
  if (!stored) return false;
  return (
    stored.invoiceId === requested.invoiceId &&
    stored.amountCents === requested.amountCents &&
    stored.approvedAmountCents === requested.approvedAmountCents &&
    stored.currency === requested.currency &&
    stored.reason === requested.reason &&
    stored.review === requested.review &&
    (stored.dueDate ?? null) === (requested.dueDate ?? null) &&
    stored.lineFingerprint === requested.lineFingerprint &&
    stored.snapshotDigest === requested.snapshotDigest &&
    JSON.stringify(stored.lines ?? []) === JSON.stringify(requested.lines ?? [])
  );
}
