// Release collects a card invoice or sends an emailed one.
//
// The live invoice is read again and has to belong to this conversion and
// match the approved amount before it is finalized. Pay and send use an
// idempotency key. A decline is unpaid. A timeout is uncertain. Neither is
// recorded as released.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { assertApprovedInvoice } from './contract-conversion-invoice-match.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export type ReleaseCollection =
  | { ok: true; id: string; status: string | null }
  | { ok: false; kind: 'unpaid' | 'uncertain'; invoiceId: string };

export async function collectInvoiceForRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<ReleaseCollection> {
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  assertThisConversion(invoice, record);
  assertApprovedInvoice(invoice, record);
  await assertLiveSubscription(record, invoice, deps);
  if (record.material.terms.collectionMethod === 'charge_automatically') {
    return collectCardInvoice(record, invoice, deps);
  }
  return sendEmailedInvoice(record, invoice, deps);
}

async function collectCardInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<ReleaseCollection> {
  let current = invoice;
  if (current.status === 'paid') return { ok: true, id: current.id, status: current.status };
  try {
    if (current.status === 'draft') {
      await deps.stripe.invoices.update(current.id, { auto_advance: true });
      current = await deps.stripe.invoices.finalizeInvoice(current.id);
    }
    if (current.status === 'open') {
      const method =
        record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId ?? undefined;
      current = await deps.stripe.invoices.pay(
        current.id,
        method ? { payment_method: method } : {},
        { idempotencyKey: payKey(record, current.id) },
      );
    }
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  if (current.status !== 'paid') return { ok: false, kind: 'unpaid', invoiceId: current.id };
  return { ok: true, id: current.id, status: current.status };
}

async function sendEmailedInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<ReleaseCollection> {
  let current = invoice;
  if (current.status === 'draft') {
    await deps.stripe.invoices.update(current.id, { auto_advance: false });
    current = await deps.stripe.invoices.finalizeInvoice(current.id);
  }
  if (record.firstInvoice?.sentAt) return { ok: true, id: current.id, status: current.status };
  try {
    current = await deps.stripe.invoices.sendInvoice(current.id, {
      idempotencyKey: `contract-invoice-send-${record.conversionId}`,
    });
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  return { ok: true, id: current.id, status: current.status };
}

function payKey(record: ConversionRecord, invoiceId: string): string {
  const operationId = record.releaseOperationId;
  if (!operationId) {
    refuseConversion('release_not_ready', 'Release has no operation id.');
  }
  return `contract-invoice-pay-${invoiceId}-${operationId}`;
}

async function assertLiveSubscription(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = record.stripeSubscriptionId;
  if (!subscriptionId) {
    refuseConversion('invoice_not_held', 'This conversion has no contract subscription.');
  }
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.metadata?.filone_conversion_id !== record.conversionId) {
    refuseConversion(
      'release_subscription_mismatch',
      'The live subscription is not this conversion.',
    );
  }
  if (subscription.collection_method !== record.material.terms.collectionMethod) {
    refuseConversion(
      'release_collection_mismatch',
      'The live subscription is not collected the way the preview approved.',
    );
  }
  if (
    invoice.collection_method &&
    invoice.collection_method !== record.material.terms.collectionMethod
  ) {
    refuseConversion(
      'release_collection_mismatch',
      'The invoice is not collected the way the preview approved.',
    );
  }
}

function assertThisConversion(invoice: Stripe.Invoice, record: ConversionRecord): void {
  if (
    invoice.metadata?.filone_conversion_id !== record.conversionId ||
    invoice.metadata?.filone_invoice_role !== 'first'
  ) {
    refuseConversion('invoice_not_held', 'The invoice is not this conversion’s first invoice.');
  }
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer && customer !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('wrong_customer', 'The invoice belongs to a different customer.');
  }
}

export function paymentFailureKind(error: unknown): 'unpaid' | 'uncertain' | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  const type = 'type' in error && typeof error.type === 'string' ? error.type : '';
  if (
    code === 'card_declined' ||
    code === 'card_decline_rate_limit_exceeded' ||
    type === 'card_error'
  ) {
    return 'unpaid';
  }
  if (
    code === 'timeout' ||
    code === 'ETIMEDOUT' ||
    type === 'StripeConnectionError' ||
    type === 'api_connection_error'
  ) {
    return 'uncertain';
  }
  return undefined;
}
