// Every line of an invoice is read before a fee is added.
//
// The first page is not the invoice. A line on a later page can already
// cover the approved period, and that refusal happens before any write.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { loadInvoiceLines } from './contract-conversion-invoice-match.ts';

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
