// A claimed invoice is read again before it is tagged.
//
// Redelivery can arrive after the draft was finalized, marked by another
// conversion, or after a second covering fee appeared. Those checks happen
// before invoices.update.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  invoiceLineFingerprint,
  lineIdentityKey,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import {
  assertClearExcept,
  draftQualifiesForHold,
} from './contract-conversion-invoice-preflight.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function assertRecoverableHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<'draft' | 'not_draft'> {
  if (customerId(invoice) !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('invoice_not_held', 'The invoice belongs to another customer.');
  }
  if (
    !record.stripeSubscriptionId ||
    invoiceSubscriptionId(invoice) !== record.stripeSubscriptionId
  ) {
    refuseConversion('invoice_not_held', 'The invoice belongs to another subscription.');
  }
  const owner = invoice.metadata?.filone_conversion_id;
  if (owner && owner !== record.conversionId) {
    refuseConversion('invoice_already_exists', 'The invoice belongs to another conversion.');
  }
  if (invoice.status !== 'draft') return 'not_draft';
  const lines = await loadInvoiceLines(invoice, deps);
  if (!draftQualifiesForHold(invoice, lines, record)) {
    refuseConversion(
      'invoice_not_held',
      'The invoice no longer matches the approved first period.',
    );
  }
  await assertClearExcept(record, record.stripeSubscriptionId, invoice.id, deps);
  return 'draft';
}

/** The draft is read again in the moment before invoices.update. */
export async function revalidateDraftForWrite(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const fresh = await deps.stripe.invoices.retrieve(invoiceId);
  const lines = await loadInvoiceLines(fresh, deps);
  if (!draftQualifiesForHold(fresh, lines, record)) {
    refuseConversion(
      'invoice_not_held',
      'The invoice no longer matches the approved first period.',
    );
  }
  return fresh;
}

/** The post-update read has to still be the invoice this conversion just held. */
export function readBackCanBeConfirmed(input: {
  record: ConversionRecord;
  before: Stripe.Invoice;
  beforeLines: Stripe.InvoiceLineItem[];
  after: Stripe.Invoice;
  afterLines: Stripe.InvoiceLineItem[];
}): boolean {
  const { record, before, beforeLines, after, afterLines } = input;
  if (after.status !== 'draft' || after.auto_advance !== false) return false;
  if (after.metadata?.filone_conversion_id !== record.conversionId) return false;
  if (after.metadata?.filone_invoice_role !== 'first') return false;
  if (afterLines.length === 0) return false;
  if (!draftQualifiesForHold(after, afterLines, record)) return false;
  return !heldLinesChanged(before, beforeLines, after, afterLines);
}

/** Quantity, price, item, discounts, and tax count, not only the amount. */
export function heldLinesChanged(
  before: Stripe.Invoice,
  beforeLines: Stripe.InvoiceLineItem[],
  after: Stripe.Invoice,
  afterLines: Stripe.InvoiceLineItem[],
): boolean {
  if (before.id !== after.id) return true;
  if (String(before.amount_due ?? '') !== String(after.amount_due ?? '')) return true;
  if (String(before.total ?? '') !== String(after.total ?? '')) return true;
  if ((before.currency ?? '') !== (after.currency ?? '')) return true;
  if (invoiceLineFingerprint(beforeLines) !== invoiceLineFingerprint(afterLines)) return true;
  return lineIdentityKey(before, beforeLines) !== lineIdentityKey(after, afterLines);
}

function customerId(invoice: Stripe.Invoice): string | undefined {
  const customer = invoice.customer;
  if (typeof customer === 'string') return customer;
  if (
    customer &&
    typeof customer === 'object' &&
    'id' in customer &&
    typeof customer.id === 'string'
  ) {
    return customer.id;
  }
  return undefined;
}
