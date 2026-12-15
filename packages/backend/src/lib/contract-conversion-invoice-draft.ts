// The first invoice is a draft this conversion created.
//
// A retry that finds that draft with no fee line adds the line once. The
// stored invoice is the live amount, currency, and lines. Later invoices on
// the subscription are not held here.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  assertApprovedInvoice,
  invoiceMatchesApproved,
  liveInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import { type ConversionRecord, type StoredInvoice } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function holdFirstInvoice(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = requiredSubscription(record);
  const tagged = await taggedDrafts(subscriptionId, record, deps);
  const existing = tagged[0];
  if (existing) {
    record.firstInvoice = await finishDraft(existing, record, deps);
    return;
  }
  if (record.material.mode === 'adopt') return;
  await createHeldInvoice(record, subscriptionId, deps);
}

async function finishDraft(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  const withLine = invoiceMatchesApproved(invoice, record)
    ? invoice
    : await addFeeLine(invoice.id, record, deps);
  assertApprovedInvoice(withLine, record);
  return storedInvoice(withLine, record);
}

async function createHeldInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const terms = record.material.terms;
  const created = await deps.stripe.invoices.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      subscription: subscriptionId,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      collection_method: terms.collectionMethod,
      ...(terms.daysUntilDue !== null ? { days_until_due: terms.daysUntilDue } : {}),
      metadata: {
        filone_conversion_id: record.conversionId,
        filone_invoice_role: 'first',
      },
    },
    { idempotencyKey: `contract-invoice-${record.conversionId}` },
  );
  const finished = await finishDraft(created, record, deps);
  record.firstInvoice = finished;
}

async function addFeeLine(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const line = record.material.charges.firstInvoice.lines[0];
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
      metadata: { filone_conversion_id: record.conversionId },
    },
    { idempotencyKey: `contract-invoice-item-${record.conversionId}` },
  );
  return deps.stripe.invoices.retrieve(invoiceId);
}

async function taggedDrafts(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice[]> {
  const drafts = await listDraftInvoices(subscriptionId, deps);
  const tagged: Stripe.Invoice[] = [];
  for (const candidate of drafts) {
    const full = await deps.stripe.invoices.retrieve(candidate.id);
    if (draftBelongsToConversion(full, record)) tagged.push(full);
  }
  return tagged;
}

function draftBelongsToConversion(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

async function listDraftInvoices(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<{ id: string }[]> {
  return collectStripePages((startingAfter) =>
    deps.stripe.invoices.list({
      subscription: subscriptionId,
      status: 'draft',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
}

function storedInvoice(invoice: Stripe.Invoice, record: ConversionRecord): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: liveInvoiceLines(invoice),
    waitingForRelease: true,
  };
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
