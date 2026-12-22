// A release of a hold that no longer matches what was confirmed.
//
// A hold of the wrong amount can still be released once the live invoice is
// the approved one. A hold of the approved amount that then changes needs a
// review. A reviewed full-period release can collect only Stripe's own cycle.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { noteChangedHoldReview } from './contract-conversion-hold-read.ts';
import {
  genuineCycleFee,
  holdReadBack,
  invoiceMatchesApproved,
  invoiceMismatch,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function refuseMovedHold(
  record: ConversionRecord,
  evidence: ReturnType<typeof holdReadBack> | undefined,
  deps: ContractConversionDeps,
): Promise<void> {
  const confirmed = record.holdSnapshot?.snapshotDigest;
  if (!evidence || !confirmed || evidence.snapshotDigest === confirmed) return;
  if (record.invoiceMismatch) return;
  if (!record.firstInvoice) return;
  const invoice = await deps.stripe.invoices.retrieve(record.firstInvoice.id);
  const lines = await loadInvoiceLines(invoice, deps);
  const heldAmount = record.holdSnapshot?.amountCents;
  const approvedAmount = record.material.charges.firstInvoice.amountCents;
  if (
    heldAmount !== approvedAmount &&
    invoiceMatchesApproved(invoice, record, lines) &&
    genuineCycleFee(invoice, lines, record)
  ) {
    return;
  }
  if (invoiceMismatch(invoice, record, lines)) return;
  await noteChangedHoldReview(record, invoice, deps);
  refuseConversion(
    'invoice_needs_review',
    'The held invoice changed after it was confirmed. An approver has to release it after review or reject it.',
  );
}

export async function assertGenuineReviewedRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.charges.firstInvoiceKind !== 'full_period') return;
  const invoiceId = record.invoiceMismatch?.invoiceId ?? record.firstInvoice?.id;
  if (!invoiceId) return;
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  const lines = await loadInvoiceLines(invoice, deps);
  if (genuineCycleFee(invoice, lines, record)) return;
  refuseConversion(
    'invoice_needs_review',
    "A reviewed release can collect only Stripe's cycle fee for the approved period.",
  );
}
