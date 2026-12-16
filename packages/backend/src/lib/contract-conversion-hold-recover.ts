// A claimed invoice is read again before it is tagged.
//
// Redelivery can arrive after the draft was finalized, marked by another
// conversion, or after a second covering fee appeared. Those checks happen
// before invoices.update.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { loadInvoiceLines } from './contract-conversion-invoice-match.ts';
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
