// The live invoice has to be the approved first invoice.
//
// The fee line is the one whose price or subscription item is the approved
// fee, at the approved amount. A zero-amount metered line is the usage item
// and is allowed. Currency and the total still have to match. Any other
// charge or credit is refused. Stripe's own wording is not compared.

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

export function invoiceMismatch(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
): string | undefined {
  const approved = record.material.charges.firstInvoice;
  if ((invoice.currency ?? '') !== 'usd' || invoice.currency !== record.material.terms.currency) {
    return 'currency';
  }
  if (String(invoice.amount_due ?? '') !== approved.amountCents) return 'amount';
  const lines = invoice.lines?.data ?? [];
  const fee = lines.find((line) => isFeeLine(line, record));
  if (!fee) return 'fee';
  const approvedFee = approved.lines[0];
  if (!approvedFee || String(fee.amount ?? 0) !== approvedFee.amountCents) return 'fee_amount';
  for (const line of lines) {
    if (line === fee) continue;
    if ((line.amount ?? 0) < 0) return 'credit';
    if (isZeroMetered(line)) continue;
    return 'unexplained';
  }
  return undefined;
}

function isFeeLine(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  const approvedFee = record.material.charges.firstInvoice.lines[0];
  if (!approvedFee || String(line.amount ?? 0) !== approvedFee.amountCents) return false;
  const priceId = linePriceId(line);
  const itemId = lineItemId(line);
  if (record.feePriceId && priceId === record.feePriceId) return true;
  if (record.feeSubscriptionItemId && itemId === record.feeSubscriptionItemId) return true;
  if (!priceId && !itemId && !isMetered(line)) return true;
  if (!record.feePriceId && !record.feeSubscriptionItemId && !isMetered(line)) return true;
  return false;
}

function isZeroMetered(line: Stripe.InvoiceLineItem): boolean {
  return isMetered(line) && (line.amount ?? 0) === 0;
}

function isMetered(line: Stripe.InvoiceLineItem): boolean {
  return lineUsage(line) === 'metered';
}

type LineShape = Stripe.InvoiceLineItem & {
  price?: string | { id?: string; recurring?: { usage_type?: string | null } | null } | null;
  subscription_item?: string | { id?: string } | null;
  pricing?: { price_details?: { price?: string } | null } | null;
};

function linePriceId(line: Stripe.InvoiceLineItem): string | undefined {
  const shaped = line as LineShape;
  if (typeof shaped.price === 'string' && shaped.price) return shaped.price;
  if (shaped.price && typeof shaped.price === 'object' && shaped.price.id) return shaped.price.id;
  const priced = shaped.pricing?.price_details?.price;
  return priced || undefined;
}

function lineItemId(line: Stripe.InvoiceLineItem): string | undefined {
  const shaped = line as LineShape;
  if (typeof shaped.subscription_item === 'string' && shaped.subscription_item) {
    return shaped.subscription_item;
  }
  if (shaped.subscription_item && typeof shaped.subscription_item === 'object') {
    return shaped.subscription_item.id;
  }
  const parent = line.parent?.subscription_item_details?.subscription_item;
  if (typeof parent === 'string' && parent) return parent;
  return undefined;
}

function lineUsage(line: Stripe.InvoiceLineItem): string | undefined {
  const shaped = line as LineShape;
  if (shaped.price && typeof shaped.price === 'object') {
    return shaped.price.recurring?.usage_type ?? undefined;
  }
  return undefined;
}
