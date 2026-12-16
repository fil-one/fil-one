// Reads every payment on an invoice, and settles a zero-dollar invoice.
//
// A missing or non-boolean has_more is a refusal. An empty page or a repeated
// cursor is a refusal. A zero invoice is settled only when nothing was allocated.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function zeroDollarSettlement(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<{ ok: true; id: string; status: string | null }> {
  if (!explicitZeroInvoice(invoice)) {
    refuseConversion('invoice_amount_mismatch', 'The zero invoice is not settled at zero.');
  }
  if (invoice.status !== 'paid' && invoice.status !== 'open') {
    refuseConversion('invoice_amount_mismatch', 'The zero invoice is not settled.');
  }
  const payments = await allPayments(invoice, deps);
  for (const entry of payments) {
    const amount = amountPaid(entry);
    if (typeof entry.status !== 'string' || amount === undefined) {
      refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
    }
    if (entry.status === 'paid' || amount !== 0) {
      refuseConversion('invoice_amount_mismatch', 'The zero invoice has a payment allocation.');
    }
  }
  return { ok: true, id: invoice.id, status: invoice.status };
}

function explicitZeroInvoice(invoice: Stripe.Invoice): boolean {
  return (
    invoice.amount_due === 0 &&
    invoice.amount_remaining === 0 &&
    invoice.total === 0 &&
    invoice.amount_paid === 0
  );
}

export async function allPayments(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<
  { id?: string; status?: string; payment?: { payment_intent?: unknown; charge?: unknown } }[]
> {
  const page = invoice.payments;
  if (!page?.data) {
    refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
  }
  if (page.data.length === 0) {
    if (paymentsContinue(page.has_more)) {
      refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
    }
    return [];
  }
  const data: {
    id?: string;
    status?: string;
    payment?: { payment_intent?: unknown; charge?: unknown };
  }[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  acceptPaymentPage(data, seen, cursors, page.data);
  let hasMore = paymentsContinue(page.has_more);
  let guard = 0;
  while (hasMore) {
    guard += 1;
    const cursor = data.at(-1)?.id;
    if (!cursor || guard > 20 || !cursors.has(cursor)) {
      refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
    }
    const next = await deps.stripe.invoices.listPayments(invoice.id, {
      starting_after: cursor,
      limit: 100,
    });
    if (next.data.length === 0 || repeatsPayment(next.data, seen, cursors)) {
      refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
    }
    acceptPaymentPage(data, seen, cursors, next.data);
    hasMore = paymentsContinue(next.has_more);
  }
  return data;
}

type PaymentRow = {
  id?: string;
  status?: string;
  payment?: { payment_intent?: unknown; charge?: unknown };
};

function acceptPaymentPage(
  data: PaymentRow[],
  seen: Set<string>,
  cursors: Set<string>,
  page: PaymentRow[],
): void {
  for (const entry of page) {
    if (entry.id && (seen.has(entry.id) || cursors.has(entry.id))) {
      refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
    }
    if (entry.id) seen.add(entry.id);
    data.push(entry);
  }
  const cursor = page.at(-1)?.id;
  if (cursor) cursors.add(cursor);
}

function repeatsPayment(
  page: { id?: string }[],
  seen: ReadonlySet<string>,
  cursors: ReadonlySet<string>,
): boolean {
  return page.some(
    (entry) => entry.id !== undefined && (seen.has(entry.id) || cursors.has(entry.id)),
  );
}

function paymentsContinue(hasMore: unknown): boolean {
  if (typeof hasMore !== 'boolean') {
    refuseConversion('invoice_amount_mismatch', 'The invoice payments could not be read.');
  }
  return hasMore;
}

function amountPaid(entry: object): number | undefined {
  if (!('amount_paid' in entry)) return undefined;
  const amount = entry.amount_paid;
  return typeof amount === 'number' ? amount : undefined;
}
