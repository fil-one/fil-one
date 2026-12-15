// The live invoice has to be the approved first invoice.
//
// Amount, currency, and lines come from Stripe. A missing line is a refusal.
// The preview is not copied in to fill the gap.

import type Stripe from 'stripe';

import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export function invoiceMatchesApproved(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return invoiceMismatch(invoice, record) === undefined;
}

export function assertApprovedInvoice(invoice: Stripe.Invoice, record: ConversionRecord): void {
  const mismatch = invoiceMismatch(invoice, record);
  if (!mismatch) return;
  refuseConversion(
    'invoice_mismatch',
    `The live invoice does not match the approved first invoice (${mismatch}).`,
  );
}

export function liveInvoiceLines(
  invoice: Stripe.Invoice,
): { description: string; amountCents: string }[] {
  return (invoice.lines?.data ?? []).map((line) => ({
    description: line.description ?? '',
    amountCents: String(line.amount ?? 0),
  }));
}

function invoiceMismatch(invoice: Stripe.Invoice, record: ConversionRecord): string | undefined {
  const approved = record.material.charges.firstInvoice;
  if (String(invoice.amount_due ?? '') !== approved.amountCents) return 'amount';
  if ((invoice.currency ?? '') !== record.material.terms.currency) return 'currency';
  const lines = liveInvoiceLines(invoice);
  if (lines.length !== approved.lines.length) return 'lines';
  for (const [index, line] of lines.entries()) {
    const want = approved.lines[index];
    if (!want || line.description !== want.description || line.amountCents !== want.amountCents) {
      return 'lines';
    }
  }
  return undefined;
}
