// Every line of an invoice is read before a fee is added.
//
// The first page is not the invoice. A line on a later page can already
// cover the approved period, and that refusal happens before any write.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { loadInvoiceLines, priorLineCovers } from './contract-conversion-invoice-match.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

/**
 * A nonzero open or paid invoice whose lines cannot be read covers the period.
 * A $0 line does not. A nonzero line with no period does.
 */
export async function priorFeeCovers(
  invoice: Stripe.Invoice,
  period: { start: number; end: number },
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<boolean> {
  const nonzero = (invoice.amount_due ?? 0) !== 0 || (invoice.total ?? 0) !== 0;
  const page = invoice.lines;
  if (!page || !Array.isArray(page.data) || typeof page.has_more !== 'boolean') return nonzero;
  let lines: Stripe.InvoiceLineItem[];
  try {
    lines = await loadInvoiceLines(invoice, deps);
  } catch {
    return nonzero;
  }
  if (lines.length === 0) return nonzero;
  return lines.some((line) => priorLineCovers(line, record, period.start, period.end));
}

export async function linesCoverPeriod(
  invoice: Stripe.Invoice,
  period: { start: number; end: number; emptyCovers: boolean },
  deps: ContractConversionDeps,
): Promise<boolean> {
  const lines = await loadInvoiceLines(invoice, deps);
  if (lines.length === 0) return period.emptyCovers;
  return lines.some((line) => lineOverlaps(line, period.start, period.end, period.emptyCovers));
}

function lineOverlaps(
  line: Stripe.InvoiceLineItem,
  start: number,
  end: number,
  missingCovers: boolean,
): boolean {
  if (!line.period) return missingCovers;
  return line.period.start < end && line.period.end > start;
}
