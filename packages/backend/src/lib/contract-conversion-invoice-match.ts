// The live invoice has to be the approved first invoice.
//
// A fee line is identified by the stored invoice item, price, or subscription
// item. A zero line is the
// metered item only when it carries that price or item. Currency, amount_due,
// total, and the fee line's service period still have to match. An unidentified
// fee line is refused. Stripe's own wording is not compared.

import { createHash } from 'node:crypto';
import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { HoldReadBack } from './contract-conversion-hold-snapshot.ts';
import type { ConversionRecord, InvoiceMismatchState } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export function invoiceMatchesApproved(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[] = invoice.lines?.data ?? [],
): boolean {
  return invoiceMismatch(invoice, record, lines) === undefined;
}

export function assertApprovedInvoice(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines?: Stripe.InvoiceLineItem[],
): void {
  const mismatch = invoiceMismatch(invoice, record, lines);
  if (!mismatch) return;
  refuseConversion(
    'invoice_mismatch',
    `The live invoice does not match the approved first invoice (${mismatch}).`,
  );
}

export async function loadInvoiceLines(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.InvoiceLineItem[]> {
  // A missing page, or a page that does not say whether more lines exist, is
  // not evidence. Callers that must fail closed do that before they get here.
  if (!invoice.lines || !Array.isArray(invoice.lines.data)) refuseLines();
  if (typeof invoice.lines.has_more !== 'boolean') refuseLines();
  const lines = [...invoice.lines.data];
  if (invoice.lines?.has_more !== true) return lines;
  const seen = new Set<string>();
  let startingAfter = requiredLineCursor(lines.at(-1));
  seen.add(startingAfter);
  let more = true;
  while (more) {
    const page = await deps.stripe.invoices.listLineItems(invoice.id, {
      limit: 100,
      starting_after: startingAfter,
    });
    if (!page || !Array.isArray(page.data) || page.data.length === 0) refuseLines();
    if (typeof page.has_more !== 'boolean') refuseLines();
    lines.push(...page.data);
    more = page.has_more;
    const next = requiredLineCursor(page.data.at(-1));
    if (seen.has(next)) refuseLines();
    seen.add(next);
    startingAfter = next;
  }
  return lines;
}

function refuseLines(): never {
  refuseConversion('invoice_mismatch', 'The invoice lines could not be read.');
}

function requiredLineCursor(line: Stripe.InvoiceLineItem | undefined): string {
  const id = lineId(line);
  if (!id) refuseLines();
  return id;
}

export function liveInvoiceLines(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[] = invoice.lines?.data ?? [],
): { description: string; amountCents: string }[] {
  return lines.map((line) => ({
    description: line.description ?? '',
    amountCents: String(line.amount ?? 0),
  }));
}

export function invoiceMismatch(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[] = invoice.lines?.data ?? [],
): string | undefined {
  const approved = record.material.charges.firstInvoice;
  const header = headerMismatch(invoice, approved.amountCents, record.material.terms.currency);
  if (header) return header;
  const fee = lines.find((line) => isFeeLine(line, record));
  if (!fee) return 'fee';
  const feeProblem = feeMismatch(fee, approved);
  if (feeProblem) return feeProblem;
  return extraLineMismatch(lines, fee, record);
}

function headerMismatch(
  invoice: Stripe.Invoice,
  amountCents: string,
  currency: string,
): string | undefined {
  if ((invoice.currency ?? '') !== 'usd' || invoice.currency !== currency) return 'currency';
  if (String(invoice.amount_due ?? '') !== amountCents) return 'amount';
  if (totalDiffers(invoice.total, amountCents)) return 'total';
  return undefined;
}

function totalDiffers(total: number | null | undefined, amountCents: string): boolean {
  return typeof total !== 'number' || String(total) !== amountCents;
}

function feeMismatch(
  fee: Stripe.InvoiceLineItem,
  approved: ConversionRecord['material']['charges']['firstInvoice'],
): string | undefined {
  const approvedFee = approved.lines[0];
  if (!approvedFee || String(fee.amount ?? 0) !== approvedFee.amountCents) return 'fee_amount';
  if (!periodMatches(fee, approved.periodStart, approved.periodEnd)) return 'period';
  return undefined;
}

function extraLineMismatch(
  lines: Stripe.InvoiceLineItem[],
  fee: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): string | undefined {
  for (const line of lines) {
    if (line === fee) continue;
    if ((line.amount ?? 0) < 0) return 'credit';
    if (isZeroMetered(line, record)) continue;
    return 'unexplained';
  }
  return undefined;
}

export function holdReadBack(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
): HoldReadBack {
  return {
    invoiceId: invoice.id,
    status: invoice.status ?? null,
    // Missing is not off. A hold needs the explicit false Stripe stored.
    autoAdvance: invoice.auto_advance !== false,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? '',
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    snapshotDigest: invoiceSnapshotDigest(digestInvoice(invoice), lines),
    lines: lines.map((line) => ({
      description: line.description ?? '',
      amountCents: String(line.amount ?? 0),
      priceId: linePriceId(line) ?? null,
      itemId: lineItemId(line) ?? null,
      periodStart: line.period?.start ?? null,
      periodEnd: line.period?.end ?? null,
    })),
  };
}

export function stripeReadAt(deps: { now: Date; clock?: () => Date }): string {
  return (deps.clock?.() ?? deps.now).toISOString();
}

function digestInvoice(invoice: Stripe.Invoice): Stripe.Invoice {
  if (invoice.status && invoice.status !== 'draft') return { ...invoice, due_date: null };
  return invoice;
}

export function invoiceSnapshotDigest(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
): string {
  return createHash('sha256').update(canonicalInvoiceSnapshot(invoice, lines)).digest('hex');
}

function canonicalInvoiceSnapshot(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
): string {
  const rows = lines.map((line) => {
    const price = linePriceId(line) ?? '';
    const item = lineItemId(line) ?? '';
    const description = line.description ?? '';
    const quantity = line.quantity ?? '';
    // Line id and the manual invoice item are part of the digest, so replacing
    // either one is a different invoice even when the amount and period match.
    return [
      line.id ?? '',
      price,
      item,
      manualInvoiceItemId(line) ?? '',
      line.period?.start ?? '',
      line.period?.end ?? '',
      line.amount ?? 0,
      description,
      quantity,
      joinedReferences(line.discounts),
      joinedTax(line.taxes),
    ].join('|');
  });
  rows.sort();
  // due_date is left out. Finalize writes it, and a reviewed draft must still
  // match whether the draft was dated or not. The snapshot keeps the real date.
  const header = [
    invoice.id,
    invoice.currency ?? '',
    '',
    invoice.amount_due ?? '',
    invoice.total ?? '',
    discountDigest(invoice),
    taxDigest(invoice),
  ].join('|');
  return `${header}\n${rows.join('\n')}`;
}

function discountDigest(invoice: Stripe.Invoice): string {
  const ids = (invoice.discounts ?? []).map((discount) => referenceId(discount));
  const amounts = (invoice.total_discount_amounts ?? []).map(
    (entry) => `${referenceId(entry.discount)}:${entry.amount}`,
  );
  return [...ids, ...amounts].sort().join(',');
}

function taxDigest(invoice: Stripe.Invoice): string {
  return (invoice.total_taxes ?? [])
    .map((entry) => `${entry.tax_rate_details?.tax_rate ?? ''}:${entry.amount}`)
    .sort()
    .join(',');
}

function referenceId(value: string | { id?: string } | null | undefined): string {
  if (typeof value === 'string') return value;
  return value?.id ?? '';
}

export function pendingMismatchState(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
  reason: string,
): InvoiceMismatchState {
  return {
    invoiceId: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    approvedAmountCents: record.material.charges.firstInvoice.amountCents,
    currency: invoice.currency ?? record.material.terms.currency,
    reason,
    review: 'pending',
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: lines.map((line) => ({
      description: line.description ?? '',
      amountCents: String(line.amount ?? 0),
    })),
    lineFingerprint: invoiceLineFingerprint(lines),
    snapshotDigest: invoiceSnapshotDigest(digestInvoice(invoice), lines),
  };
}

export function invoiceLineFingerprint(lines: Stripe.InvoiceLineItem[]): string {
  return lines
    .map(
      (line) =>
        `${line.amount ?? 0}|${line.period?.start ?? ''}|${line.period?.end ?? ''}|${line.description ?? ''}`,
    )
    .sort()
    .join('\n');
}

export function isIdentifiedFeeLine(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): boolean {
  return isFeeLine(line, record);
}

/** A metered usage line is not the contract fee, whatever its amount. */
export function isMeteredUsageLine(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): boolean {
  const priceId = linePriceId(line);
  const itemId = lineItemId(line);
  if (record.meteredPriceId && priceId === record.meteredPriceId) return true;
  if (record.meteredSubscriptionItemId && itemId === record.meteredSubscriptionItemId) return true;
  return false;
}

/**
 * Prior billing is an overlapping fee line. A metered line is not. An
 * unidentified nonzero line covers only when its period overlaps. A line with
 * no period fails closed.
 */
export function priorLineCovers(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
  start: number,
  end: number,
): boolean {
  if (isMeteredUsageLine(line, record)) return false;
  const amount = line.amount ?? 0;
  if (amount === 0) return false;
  if (isIdentifiedFeeLine(line, record)) {
    if (!line.period) return true;
    return line.period.start < end && line.period.end > start;
  }
  if (!line.period) return true;
  return line.period.start < end && line.period.end > start;
}

function isFeeLine(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  const invoiceItem = manualInvoiceItemId(line);
  if (invoiceItem) return manualFeeIsOurs(line, invoiceItem, record);
  const priceId = linePriceId(line);
  const itemId = lineItemId(line);
  if (record.feePriceId && priceId === record.feePriceId) return true;
  if (record.feeSubscriptionItemId && itemId === record.feeSubscriptionItemId) return true;
  return false;
}

function manualFeeIsOurs(
  line: Stripe.InvoiceLineItem,
  invoiceItem: string,
  record: ConversionRecord,
): boolean {
  if (record.feeInvoiceItemId && invoiceItem === record.feeInvoiceItemId) return true;
  // A cycle fee is a subscription line. A manual item on the fee price is not it.
  if (record.material.charges.firstInvoiceKind === 'full_period') return false;
  return (
    line.metadata?.filone_conversion_id === record.conversionId &&
    line.parent?.type === 'invoice_item_details'
  );
}

/** A full-period correction still has to be Stripe's own cycle, not a manual item. */
export function genuineCycleFee(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (record.material.charges.firstInvoiceKind !== 'full_period') return true;
  if (invoice.billing_reason !== 'subscription_cycle') return false;
  const start = record.material.charges.firstInvoice.periodStart;
  const end = record.material.charges.firstInvoice.periodEnd;
  return lines.some(
    (line) =>
      !manualInvoiceItemId(line) && isFeeLine(line, record) && periodMatches(line, start, end),
  );
}

/** A fee price, fee item, or checkpointed invoice item, including a manual one. */
export function isProtectiveFeeLine(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): boolean {
  // Collection still ignores a manual item. A hold still has to see one, and
  // it still has to see a stub line this conversion already marked.
  if (isFeeLine(line, record)) return true;
  if (isMeteredUsageLine(line, record)) return false;
  const priceId = linePriceId(line);
  if (record.feePriceId && priceId === record.feePriceId) return true;
  const itemId = lineItemId(line);
  if (record.feeSubscriptionItemId && itemId === record.feeSubscriptionItemId) return true;
  const invoiceItem = manualInvoiceItemId(line);
  return Boolean(record.feeInvoiceItemId && invoiceItem === record.feeInvoiceItemId);
}

function manualInvoiceItemId(line: Stripe.InvoiceLineItem): string | undefined {
  const invoiceItem = line.parent?.invoice_item_details?.invoice_item;
  return typeof invoiceItem === 'string' && invoiceItem.length > 0 ? invoiceItem : undefined;
}

/** Invoice id plus each line's price, item, quantity, discounts, and tax. */
export function lineIdentityKey(invoice: Stripe.Invoice, lines: Stripe.InvoiceLineItem[]): string {
  const rows = lines.map((line) =>
    [
      line.id ?? '',
      linePriceId(line) ?? legacyPriceId(line),
      lineItemId(line) ?? '',
      manualInvoiceItemId(line) ?? '',
      String(line.quantity ?? ''),
      joinedReferences(line.discounts),
      joinedTax(line.taxes),
    ].join('~'),
  );
  rows.sort();
  return [invoice.id, discountDigest(invoice), taxDigest(invoice), rows.join('\n')].join('|');
}

function legacyPriceId(line: Stripe.InvoiceLineItem): string {
  const price = (line as { price?: string | { id?: string } }).price;
  if (typeof price === 'string') return price;
  return price?.id ?? '';
}

function joinedReferences(
  values: readonly (string | { id?: string } | null)[] | null | undefined,
): string {
  return (values ?? [])
    .map((value) => referenceId(value))
    .sort()
    .join(',');
}

function joinedTax(
  taxes:
    | readonly { amount?: number; tax_rate_details?: { tax_rate?: string } | null }[]
    | null
    | undefined,
): string {
  return (taxes ?? [])
    .map((entry) => `${entry.tax_rate_details?.tax_rate ?? ''}:${entry.amount ?? ''}`)
    .sort()
    .join(',');
}

function isZeroMetered(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  if ((line.amount ?? 0) !== 0) return false;
  const priceId = linePriceId(line);
  const itemId = lineItemId(line);
  if (record.meteredPriceId && priceId === record.meteredPriceId) return true;
  if (record.meteredSubscriptionItemId && itemId === record.meteredSubscriptionItemId) return true;
  return false;
}

function periodMatches(line: Stripe.InvoiceLineItem, start: string, end: string): boolean {
  const period = line.period;
  if (!period) return false;
  return period.start === unix(start) && period.end === unix(end);
}

function linePriceId(line: Stripe.InvoiceLineItem): string | undefined {
  const price = line.pricing?.price_details?.price;
  return typeof price === 'string' && price ? price : undefined;
}

function lineItemId(line: Stripe.InvoiceLineItem): string | undefined {
  const item = line.parent?.subscription_item_details?.subscription_item;
  return typeof item === 'string' && item ? item : undefined;
}

function lineId(line: Stripe.InvoiceLineItem | undefined): string | undefined {
  const id = line?.id;
  if (typeof id !== 'string' || id.trim() === '' || /\s/.test(id)) return undefined;
  return id;
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
