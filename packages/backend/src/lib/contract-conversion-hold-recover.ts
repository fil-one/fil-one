// A claimed invoice is read again before it is tagged.
//
// Redelivery can arrive after the draft was finalized, marked by another
// conversion, or after a second covering fee appeared. Those checks happen
// before invoices.update.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { assertClearExcept } from './contract-conversion-invoice-preflight.ts';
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
  await assertClearExcept(record, record.stripeSubscriptionId, invoice.id, deps);
  return 'draft';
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
