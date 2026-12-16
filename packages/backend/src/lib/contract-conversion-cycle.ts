// A full-period invoice is Stripe's cycle draft for the approved period.
//
// Create mode does not make that invoice. It waits for invoice.created.
// The same selection is used by apply and by the webhook: one subscription-cycle
// draft, with the approved fee price or item, covering the approved period.
// A $0 draft whose lines end at or before the anchor is left as it is.
// An unrelated draft does not block the one cycle draft. The hold runs, then
// the worker alerts. A foreign draft is still refused before a tag is written.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { assertApprovedPeriodClear } from './contract-conversion-invoice-preflight.ts';
import {
  holdReadBack,
  invoiceMatchesApproved,
  invoiceMismatch,
  loadInvoiceLines,
  pendingMismatchState,
} from './contract-conversion-invoice-match.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export type CyclePlan =
  | { action: 'wait' }
  | { action: 'hold'; invoice: Stripe.Invoice; otherInvoiceId?: string }
  | { action: 'foreign' }
  | { action: 'many'; invoices: Stripe.Invoice[] }
  | { action: 'finalized'; invoiceId: string }
  | { action: 'other'; invoiceId: string };

export async function acceptOwnedCycleInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const plan = await planCycleHold(record, subscriptionId, deps);
  if (plan.action === 'wait') {
    record.awaitingCycle = true;
    return;
  }
  if (plan.action !== 'hold') refusePlannedCycle(plan.action);
  record.otherInvoiceId = plan.otherInvoiceId;
  await holdPlannedCycle(record, plan.invoice, deps);
}

export async function planCycleHold(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
  focus?: Stripe.Invoice,
): Promise<CyclePlan> {
  const notes = [];
  for (const invoice of await listedInvoices(subscriptionId, deps, focus)) {
    if (invoiceSubscription(invoice) !== subscriptionId) continue;
    const lines = await loadInvoiceLines(invoice, deps);
    notes.push({ invoice, kind: classifyCycle(invoice, lines, record) });
  }
  return decideCyclePlan(notes);
}

async function listedInvoices(
  subscriptionId: string,
  deps: ContractConversionDeps,
  focus: Stripe.Invoice | undefined,
): Promise<Stripe.Invoice[]> {
  let invoices = await invoicesOnSubscription(subscriptionId, deps);
  if (!focus || invoices.some((invoice) => invoice.id === focus.id)) return invoices;
  invoices = await invoicesOnSubscription(subscriptionId, deps);
  if (invoices.some((invoice) => invoice.id === focus.id)) return invoices;
  return [focus, ...invoices];
}

async function holdPlannedCycle(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.stripeSubscriptionId) {
    await assertApprovedPeriodClear(record, record.stripeSubscriptionId, invoice.id, deps);
  }
  const lines = await loadInvoiceLines(invoice, deps);
  const stored = storedCycle(invoice, record, lines);
  const claimed = await conversionStore(deps.dynamo, deps.billingTableName).claimFirstInvoice({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: stored,
    invoiceId: invoice.id,
    version: record.version,
  });
  if (claimed === 'other') {
    refuseConversion(
      'invoice_not_held',
      'A different invoice is already stored for this conversion.',
    );
  }
  if (claimed === 'claimed') record.version += 1;
  record.draftInvoiceId = invoice.id;
  record.firstInvoice = stored;
  record.invoiceHeld = false;
  await deps.stripe.invoices.update(invoice.id, {
    auto_advance: false,
    metadata: {
      ...(invoice.metadata ?? {}),
      filone_conversion_id: record.conversionId,
      filone_invoice_role: 'first',
    },
  });
  const read = await deps.stripe.invoices.retrieve(invoice.id);
  if (read.auto_advance !== false || read.status !== 'draft') {
    refuseConversion('invoice_not_held', 'The cycle invoice was not held.');
  }
  const readLines = await loadInvoiceLines(read, deps);
  const confirmedInvoice = { ...storedCycle(read, record, readLines), waitingForRelease: true };
  const holdSnapshot = holdReadBack(read, readLines);
  const confirmed = await conversionStore(deps.dynamo, deps.billingTableName).confirmHold({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: confirmedInvoice,
    holdSnapshot,
    otherInvoiceId: record.otherInvoiceId,
    version: record.version,
  });
  if (!confirmed) refuseConversion('invoice_not_held', 'The cycle invoice hold was not stored.');
  record.version += 1;
  record.invoiceHeld = true;
  record.awaitingCycle = false;
  record.firstInvoice = confirmedInvoice;
  record.holdSnapshot = holdSnapshot;
  await recordCycleMismatch(record, read, readLines, deps);
}

function refusePlannedCycle(action: 'foreign' | 'many' | 'finalized' | 'other'): never {
  if (action === 'many') {
    refuseConversion(
      'invoice_already_exists',
      'More than one invoice covers the approved first period.',
    );
  }
  if (action === 'finalized') {
    refuseConversion(
      'invoice_already_exists',
      'An invoice already covers the approved first period.',
    );
  }
  if (action === 'other') {
    refuseConversion('invoice_already_exists', 'An unrelated draft is already open.');
  }
  refuseConversion('invoice_already_exists', 'A draft belongs to another conversion.');
}

function decideCyclePlan(notes: { invoice: Stripe.Invoice; kind: CycleKind }[]): CyclePlan {
  if (notes.some((note) => note.kind === 'foreign')) return { action: 'foreign' };
  const candidates = notes.filter((note) => note.kind === 'candidate');
  const finalized = notes.filter((note) => note.kind === 'finalized');
  const other = notes.find((note) => note.kind === 'other');
  if (candidates.length + finalized.length > 1) {
    return {
      action: 'many',
      invoices: [...candidates, ...finalized].map((note) => note.invoice),
    };
  }
  const billed = finalized[0];
  if (billed && candidates.length === 0) {
    return { action: 'finalized', invoiceId: billed.invoice.id };
  }
  const chosen = candidates[0];
  if (chosen) {
    return {
      action: 'hold',
      invoice: chosen.invoice,
      ...(other ? { otherInvoiceId: other.invoice.id } : {}),
    };
  }
  if (other) return { action: 'other', invoiceId: other.invoice.id };
  return { action: 'wait' };
}

type CycleKind =
  | 'foreign'
  | 'predecessor'
  | 'empty'
  | 'candidate'
  | 'finalized'
  | 'other'
  | 'ignore';

function classifyCycle(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): CycleKind {
  const owner = invoice.metadata?.filone_conversion_id;
  if (owner && owner !== record.conversionId) return 'foreign';
  if (isZeroPredecessor(invoice, lines, record)) return 'predecessor';
  if (lines.length === 0) return 'empty';
  if (!isApprovedCycle(invoice, lines, record)) {
    return invoice.status === 'draft' ? 'other' : 'ignore';
  }
  return invoice.status === 'draft' ? 'candidate' : 'finalized';
}

function isApprovedCycle(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (invoice.billing_reason !== 'subscription_cycle') return false;
  return lines.some((line) => feeLineCovers(line, record));
}

function feeLineCovers(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  const price = line.pricing?.price_details?.price;
  const item = line.parent?.subscription_item_details?.subscription_item;
  const priceMatches = typeof price === 'string' && price === record.feePriceId;
  const itemMatches = typeof item === 'string' && item === record.feeSubscriptionItemId;
  if (!priceMatches && !itemMatches) return false;
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  return line.period?.start === start && line.period?.end === end;
}

function isZeroPredecessor(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (invoice.status !== 'draft') return false;
  if (lines.length === 0) return false;
  if ((invoice.amount_due ?? 0) !== 0 || (invoice.total ?? 0) !== 0) return false;
  const anchor = unix(record.material.anchorAt);
  return lines.every((line) => (line.period?.end ?? anchor) <= anchor);
}

async function recordCycleMismatch(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  if (invoiceMatchesApproved(invoice, record, lines)) return;
  if (record.invoiceMismatch && record.invoiceMismatch.review !== 'pending') return;
  const reason = invoiceMismatch(invoice, record, lines) ?? 'fee';
  const state = pendingMismatchState(invoice, record, lines, reason);
  const noted = await store.noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: record.version,
  });
  if (!noted) {
    const fresh = await store.get(record.orgId, record.conversionId);
    if (!sameStoredMismatch(fresh?.invoiceMismatch, state)) {
      refuseConversion('invoice_not_held', 'The invoice review could not be stored.');
    }
    if (fresh) {
      record.version = fresh.version;
      record.invoiceMismatch = fresh.invoiceMismatch;
    }
    return;
  }
  record.invoiceMismatch = state;
  record.version += 1;
}

function sameStoredMismatch(
  stored: ConversionRecord['invoiceMismatch'],
  requested: NonNullable<ConversionRecord['invoiceMismatch']>,
): boolean {
  if (!stored) return false;
  return (
    stored.invoiceId === requested.invoiceId &&
    stored.amountCents === requested.amountCents &&
    stored.review === requested.review &&
    stored.reason === requested.reason
  );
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
    waitingForRelease: false,
  };
}

function invoiceSubscription(invoice: Stripe.Invoice): string | undefined {
  const parent = invoice.parent?.subscription_details?.subscription;
  if (typeof parent === 'string') return parent;
  const legacy = (invoice as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof legacy === 'string') return legacy;
  return legacy?.id;
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
