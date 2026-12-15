// The first invoice is a draft this conversion created. A later draft on the
// same subscription is held without replacing the recorded first invoice.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import { type ConversionRecord, type StoredInvoice } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function holdFirstInvoice(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = requiredSubscription(record);
  const drafts = await listDraftInvoices(subscriptionId, deps);
  for (const candidate of drafts) {
    const full = await deps.stripe.invoices.retrieve(candidate.id);
    if (!draftBelongsToConversion(full, record)) continue;
    const held = await deps.stripe.invoices.update(full.id, { auto_advance: false });
    record.firstInvoice = storedInvoice(held, record);
    return;
  }
  if (record.material.mode === 'adopt') return;
  await createHeldInvoice(record, subscriptionId, deps);
}

function draftBelongsToConversion(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

async function createHeldInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const terms = record.material.terms;
  const description = record.material.charges.firstInvoice.lines[0]?.description ?? 'Contract fee';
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
  await deps.stripe.invoiceItems.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      invoice: created.id,
      amount: Number(record.material.charges.firstInvoice.amountCents),
      currency: terms.currency,
      description,
      metadata: { filone_conversion_id: record.conversionId },
    },
    { idempotencyKey: `contract-invoice-item-${record.conversionId}` },
  );
  const fresh = await deps.stripe.invoices.retrieve(created.id);
  record.firstInvoice = storedInvoice(fresh, record);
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
  const lines = (invoice.lines?.data ?? []).map((line) => ({
    description: line.description ?? '',
    amountCents: String(line.amount ?? 0),
  }));
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date
      ? new Date(invoice.due_date * 1000).toISOString()
      : record.material.charges.firstInvoice.dueDate,
    lines:
      lines.length > 0
        ? lines
        : record.material.charges.firstInvoice.lines.map((line) => ({
            description: line.description,
            amountCents: line.amountCents,
          })),
    waitingForRelease: true,
  };
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
