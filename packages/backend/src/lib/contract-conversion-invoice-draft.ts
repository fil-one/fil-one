// The first invoice is a draft this conversion created, or the one draft
// already open on an adopted subscription.
//
// The draft is held, and its id stored, before its lines are compared.
// A tagged draft with no lines gets the fee line once. A mismatch stays held
// and is refused. A retry requires that same draft.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  invoiceMatchesApproved,
  invoiceMismatch,
  liveInvoiceLines,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function holdFirstInvoice(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = requiredSubscription(record);
  const storedId = record.draftInvoiceId ?? record.firstInvoice?.id;
  if (storedId) {
    record.firstInvoice = await finishStoredDraft(storedId, record, deps);
    return;
  }
  const tagged = await draftsFor(subscriptionId, record, deps, 'tagged');
  const existing = tagged[0];
  if (existing) {
    record.draftInvoiceId = existing.id;
    record.firstInvoice = await finishDraft(existing, record, deps);
    return;
  }
  if (record.material.mode === 'adopt') {
    await holdAdoptedDraft(subscriptionId, record, deps);
    return;
  }
  await createHeldInvoice(record, subscriptionId, deps);
}

async function holdAdoptedDraft(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const unmarked = await draftsFor(subscriptionId, record, deps, 'unmarked');
  if (unmarked.length > 1) {
    for (const draft of unmarked) {
      await deps.stripe.invoices.update(draft.id, { auto_advance: false });
    }
    refuseConversion(
      'adopted_invoice_ambiguous',
      'The adopted subscription has more than one unmarked draft.',
    );
  }
  const draft = unmarked[0];
  if (!draft) {
    await createHeldInvoice(record, subscriptionId, deps);
    return;
  }
  await checkpointDraft(record, draft.id, deps);
  const held = await holdDraftInvoice(draft, record, deps);
  record.firstInvoice = await finishDraft(held, record, deps);
}

/** How many unmarked drafts the adopted subscription has. Webhook holds use this. */
export async function unmarkedDraftCount(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<number> {
  const unmarked = await draftsFor(subscriptionId, record, deps, 'unmarked');
  return unmarked.length;
}

/** Stops every unmarked draft from finalizing. Does not tag one as the first invoice. */
export async function holdUnmarkedDrafts(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<number> {
  const unmarked = await draftsFor(subscriptionId, record, deps, 'unmarked');
  for (const draft of unmarked) {
    await deps.stripe.invoices.update(draft.id, { auto_advance: false });
  }
  return unmarked.length;
}

async function holdDraftInvoice(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  return deps.stripe.invoices.update(invoice.id, {
    auto_advance: false,
    metadata: firstMetadata(record, invoice.metadata),
  });
}

async function finishStoredDraft(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  let invoice = await deps.stripe.invoices.retrieve(invoiceId);
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_held', 'The stored first invoice is no longer a held draft.');
  }
  if (invoice.auto_advance !== false || !belongsToConversion(invoice, record)) {
    invoice = await holdDraftInvoice(invoice, record, deps);
  }
  record.draftInvoiceId = invoiceId;
  return finishDraft(invoice, record, deps);
}

async function finishDraft(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  const lines = await loadInvoiceLines(invoice, deps);
  if (lines.length === 0) {
    if (invoice.auto_advance !== false) {
      refuseConversion('invoice_not_held', 'The first invoice draft is not held.');
    }
    await checkpointDraft(record, invoice.id, deps);
    const withLine = await addFeeLine(invoice.id, record, deps);
    const added = await loadInvoiceLines(withLine, deps);
    rememberMismatch(withLine, record, added);
    return storedInvoice(withLine, record, added);
  }
  rememberMismatch(invoice, record, lines);
  if (invoice.auto_advance !== false) {
    refuseConversion('invoice_not_held', 'The first invoice draft is not held.');
  }
  return storedInvoice(invoice, record, lines);
}

function rememberMismatch(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
): void {
  if (invoiceMatchesApproved(invoice, record, lines)) {
    if (record.invoiceMismatch?.review === 'pending') delete record.invoiceMismatch;
    return;
  }
  const reason = invoiceMismatch(invoice, record, lines) ?? 'fee';
  record.invoiceMismatch = mismatchState(invoice, record, reason);
}

async function createHeldInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.charges.firstInvoiceKind === 'full_period') return;
  await assertPeriodNotInvoiced(record, subscriptionId, deps);
  const terms = record.material.terms;
  const created = await deps.stripe.invoices.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      subscription: subscriptionId,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      collection_method: terms.collectionMethod,
      ...(terms.daysUntilDue !== null ? { days_until_due: terms.daysUntilDue } : {}),
      metadata: firstMetadata(record),
    },
    { idempotencyKey: `contract-invoice-${record.conversionId}` },
  );
  record.draftInvoiceId = created.id;
  await checkpointDraft(record, created.id, deps);
  record.firstInvoice = await finishDraft(created, record, deps);
}

async function checkpointDraft(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const saved = await store.rememberDraft({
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
  if (saved === 'lost') {
    const fresh = await store.get(record.orgId, record.conversionId);
    if (fresh?.draftInvoiceId === invoiceId) {
      record.version = fresh.version;
      record.draftInvoiceId = invoiceId;
      return;
    }
    if (fresh?.draftInvoiceId) {
      refuseConversion(
        'invoice_not_held',
        'A different draft is already stored for this conversion.',
      );
    }
    refuseConversion('invoice_not_held', 'The draft could not be stored.');
  }
  record.draftInvoiceId = invoiceId;
  if (saved === 'saved') {
    record.version += 1;
    return;
  }
  const fresh = await store.get(record.orgId, record.conversionId);
  if (fresh) record.version = fresh.version;
}

function firstMetadata(
  record: ConversionRecord,
  existing?: Stripe.Metadata | null,
): Record<string, string> {
  return {
    ...(existing ?? {}),
    filone_conversion_id: record.conversionId,
    filone_invoice_role: 'first',
  };
}

async function addFeeLine(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const approved = record.material.charges.firstInvoice;
  const line = approved.lines[0];
  if (!line) {
    refuseConversion('invoice_mismatch', 'The approved first invoice has no fee line.');
  }
  await deps.stripe.invoiceItems.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      invoice: invoiceId,
      amount: Number(line.amountCents),
      currency: record.material.terms.currency,
      description: line.description,
      period: { start: unix(approved.periodStart), end: unix(approved.periodEnd) },
      ...(record.feePriceId ? { pricing: { price: record.feePriceId } } : {}),
      metadata: { filone_conversion_id: record.conversionId },
    },
    { idempotencyKey: `contract-invoice-item-${record.conversionId}` },
  );
  return deps.stripe.invoices.retrieve(invoiceId);
}

async function draftsFor(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
  which: 'tagged' | 'unmarked',
): Promise<Stripe.Invoice[]> {
  const drafts = await collectStripePages((startingAfter) =>
    deps.stripe.invoices.list({
      subscription: subscriptionId,
      status: 'draft',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
  const matched: Stripe.Invoice[] = [];
  for (const candidate of drafts) {
    const full = await deps.stripe.invoices.retrieve(candidate.id);
    const tagged = belongsToConversion(full, record);
    if (which === 'tagged' ? tagged : !tagged && !full.metadata?.filone_conversion_id) {
      matched.push(full);
    }
  }
  return matched;
}

function belongsToConversion(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

function mismatchState(invoice: Stripe.Invoice, record: ConversionRecord, reason: string) {
  return {
    invoiceId: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    approvedAmountCents: record.material.charges.firstInvoice.amountCents,
    currency: invoice.currency ?? record.material.terms.currency,
    reason,
    review: 'pending' as const,
  };
}

function storedInvoice(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines?: Stripe.InvoiceLineItem[],
): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: liveInvoiceLines(invoice, lines),
    waitingForRelease: true,
  };
}

/** The draft this conversion already checkpointed, if it has one. */
export function storedInvoiceId(record: ConversionRecord): string | undefined {
  return record.draftInvoiceId ?? record.firstInvoice?.id;
}

async function assertPeriodNotInvoiced(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  for (const status of ['open', 'paid'] as const) {
    const listed = await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    for (const invoice of listed) {
      const full = await deps.stripe.invoices.retrieve(invoice.id);
      if (invoiceSubscriptionId(full) !== subscriptionId) continue;
      if (coversPeriod(full, start, end)) {
        refuseConversion(
          'stripe_already_invoiced',
          'Stripe already has an open or paid invoice for this period.',
        );
      }
    }
  }
}

function coversPeriod(invoice: Stripe.Invoice, start: number, end: number): boolean {
  const lines = invoice.lines?.data ?? [];
  if (lines.length === 0) return true;
  return lines.some((line) => {
    if (!line.period) return true;
    return line.period.start < end && line.period.end > start;
  });
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
