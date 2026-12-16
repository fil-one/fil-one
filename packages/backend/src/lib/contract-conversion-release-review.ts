// The invoice a person reviewed, compared again before pay or send.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  invoiceLineFingerprint,
  invoiceSnapshotDigest,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface ReviewedInvoice {
  invoiceId: string;
  amountCents: string;
  currency: string;
  lineFingerprint: string;
  snapshotDigest: string;
}

export async function stillReviewed(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<Stripe.Invoice> {
  if (!reviewed) return invoice;
  const live = await deps.stripe.invoices.retrieve(invoice.id);
  await assertReviewedSnapshot(live, reviewed, deps);
  return live;
}

export async function assertReviewedSnapshot(
  invoice: Stripe.Invoice,
  reviewed: ReviewedInvoice,
  deps: ContractConversionDeps,
): Promise<void> {
  const lines = await loadInvoiceLines(invoice, deps);
  const amount = String(invoice.amount_due ?? '');
  const total =
    invoice.total === undefined || invoice.total === null ? amount : String(invoice.total);
  const compared =
    invoice.status && invoice.status !== 'draft' ? { ...invoice, due_date: null } : invoice;
  if (
    invoice.id !== reviewed.invoiceId ||
    amount !== reviewed.amountCents ||
    total !== reviewed.amountCents ||
    invoice.currency !== reviewed.currency ||
    invoiceLineFingerprint(lines) !== reviewed.lineFingerprint ||
    invoiceSnapshotDigest(compared, lines) !== reviewed.snapshotDigest
  ) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
}
