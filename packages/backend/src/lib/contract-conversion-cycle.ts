// A full-period invoice is Stripe's cycle draft for the approved period.
//
// Nothing else is touched. An empty draft, an unrelated draft, and a draft
// tagged to another conversion are not given a fee line and are not held.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { loadInvoiceLines } from './contract-conversion-invoice-match.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function acceptOwnedCycleInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const cycle = await findCycleDraft(record, subscriptionId, deps);
  if (!cycle) return;
  await deps.stripe.invoices.update(cycle.id, {
    auto_advance: false,
    metadata: {
      ...(cycle.metadata ?? {}),
      filone_conversion_id: record.conversionId,
      filone_invoice_role: 'first',
    },
  });
  const read = await deps.stripe.invoices.retrieve(cycle.id);
  if (read.auto_advance !== false) {
    refuseConversion('invoice_not_held', 'The cycle invoice was not held.');
  }
  await rememberCycle(record, read.id, deps);
  const lines = await loadInvoiceLines(read, deps);
  record.invoiceHeld = true;
  record.firstInvoice = storedCycle(read, record, lines);
}

/** The webhook uses the same rule: only the exact cycle invoice is a candidate. */
export async function cycleDraftProblem(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<'ok' | 'empty' | 'unrelated' | 'foreign'> {
  const lines = await loadInvoiceLines(invoice, deps);
  const owner = invoice.metadata?.filone_conversion_id;
  if (owner && owner !== record.conversionId) return 'foreign';
  if (lines.length === 0) return 'empty';
  if (!coversExactPeriod(lines, record)) return 'unrelated';
  return 'ok';
}

async function findCycleDraft(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice | undefined> {
  const invoices = await invoicesOnSubscription(subscriptionId, deps);
  let cycle: Stripe.Invoice | undefined;
  for (const invoice of invoices) {
    const lines = await loadInvoiceLines(invoice, deps);
    const kind = cycleCandidateKind(invoice, lines, record);
    if (kind === 'foreign' || kind === 'billed' || kind === 'unrelated') refuseCycle(kind);
    if (kind === 'cycle') cycle = invoice;
  }
  return cycle;
}

function cycleCandidateKind(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): 'foreign' | 'empty' | 'billed' | 'cycle' | 'unrelated' | 'other' {
  const owner = invoice.metadata?.filone_conversion_id;
  const exact = coversExactPeriod(lines, record);
  if (owner && owner !== record.conversionId) return 'foreign';
  if (lines.length === 0) return 'empty';
  if (exact && invoice.status !== 'draft') return 'billed';
  if (exact) return 'cycle';
  if (invoice.status === 'draft') return 'unrelated';
  return 'other';
}

function refuseCycle(kind: 'foreign' | 'billed' | 'unrelated'): never {
  if (kind === 'billed') {
    refuseConversion(
      'invoice_already_exists',
      'An invoice already covers the approved first period.',
    );
  }
  if (kind === 'unrelated') {
    refuseConversion('invoice_already_exists', 'An unrelated draft is already open.');
  }
  refuseConversion('invoice_already_exists', 'A draft belongs to another conversion.');
}

async function invoicesOnSubscription(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice[]> {
  const invoices: Stripe.Invoice[] = [];
  for (const status of ['draft', 'open', 'paid'] as const) {
    try {
      const listed = await collectStripePages((startingAfter) =>
        deps.stripe.invoices.list({
          subscription: subscriptionId,
          status,
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
      );
      for (const invoice of listed) invoices.push(await deps.stripe.invoices.retrieve(invoice.id));
    } catch (error) {
      if (error instanceof UnreadableStripePage) {
        refuseConversion('invoice_mismatch', 'The subscription invoices could not be read.');
      }
      throw error;
    }
  }
  return invoices;
}

function coversExactPeriod(lines: Stripe.InvoiceLineItem[], record: ConversionRecord): boolean {
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  return lines.some((line) => line.period?.start === start && line.period?.end === end);
}

async function rememberCycle(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const saved = await conversionStore(deps.dynamo, deps.billingTableName).rememberDraft({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoiceId,
    version: record.version,
  });
  if (saved === 'other') {
    refuseConversion(
      'invoice_not_held',
      'A different draft is already stored for this conversion.',
    );
  }
  record.draftInvoiceId = invoiceId;
  if (saved === 'saved') record.version += 1;
}

function storedCycle(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: lines.map((line) => ({
      description: line.description ?? '',
      amountCents: String(line.amount ?? 0),
    })),
    waitingForRelease: true,
  };
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
