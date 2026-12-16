// Drafts and overlapping invoices are classified before a customer-visible write.
//
// Ambiguous or foreign drafts, and an open or paid invoice whose lines cover
// the approved period, stop commit, tag, and close-out. The selected invoice
// is the only one left out of the overlap check.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { linesCoverPeriod } from './contract-conversion-invoice-guard.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function assertInvoicesSafe(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId =
    record.stripeSubscriptionId ?? record.material.terms.stripeSubscriptionId ?? undefined;
  if (!subscriptionId) return;
  await assertDraftsSafe(record, subscriptionId, deps);
  await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
}

export async function assertApprovedPeriodClear(
  record: ConversionRecord,
  subscriptionId: string,
  excludedInvoiceId: string | undefined,
  deps: ContractConversionDeps,
): Promise<void> {
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  for (const status of ['open', 'paid'] as const) {
    const listed = await listInvoices(subscriptionId, status, deps);
    for (const invoice of listed) {
      await refuseCoveringInvoice(invoice, { subscriptionId, excludedInvoiceId, start, end }, deps);
    }
  }
}

async function listInvoices(
  subscriptionId: string,
  status: 'draft' | 'open' | 'paid',
  deps: ContractConversionDeps,
) {
  try {
    return await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('invoice_mismatch', 'The subscription invoices could not be read.');
    }
    throw error;
  }
}

async function refuseCoveringInvoice(
  invoice: { id: string },
  period: {
    subscriptionId: string;
    excludedInvoiceId: string | undefined;
    start: number;
    end: number;
  },
  deps: ContractConversionDeps,
): Promise<void> {
  if (invoice.id === period.excludedInvoiceId) return;
  const full = await deps.stripe.invoices.retrieve(invoice.id);
  if (full.id === period.excludedInvoiceId) return;
  if (invoiceSubscriptionId(full) !== period.subscriptionId) return;
  const covers = await linesCoverPeriod(
    full,
    { start: period.start, end: period.end, emptyCovers: false },
    deps,
  );
  if (!covers) return;
  refuseConversion(
    'stripe_already_invoiced',
    'Stripe already has an open or paid invoice for this period.',
  );
}

async function assertDraftsSafe(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const listed = await listInvoices(subscriptionId, 'draft', deps);
  let unmarked = 0;
  for (const invoice of listed) {
    const full = await deps.stripe.invoices.retrieve(invoice.id);
    if (invoiceSubscriptionId(full) !== subscriptionId) continue;
    const owner = full.metadata?.filone_conversion_id;
    if (owner && owner !== record.conversionId) {
      refuseConversion('invoice_already_exists', 'A draft belongs to another conversion.');
    }
    if (!owner) unmarked += 1;
  }
  if (record.material.charges.firstInvoiceKind !== 'full_period' && unmarked > 1) {
    refuseConversion(
      'adopted_invoice_ambiguous',
      'The adopted subscription has more than one unmarked draft.',
    );
  }
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
