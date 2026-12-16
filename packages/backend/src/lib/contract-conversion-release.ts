// Release collects a card invoice or sends an emailed one.
//
// The live invoice is read again and has to belong to this conversion and
// match the approved amount. Auto-advance stays off. A card invoice is paid
// with the approved method. A decline is unpaid. A timeout is uncertain.
// Neither is recorded as released.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { assertApprovedInvoice } from './contract-conversion-invoice-match.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export type ReleaseCollection =
  | { ok: true; id: string; status: string | null }
  | { ok: false; kind: 'unpaid' | 'uncertain'; invoiceId: string };

export async function collectInvoiceForRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  options?: { acceptedMismatch?: boolean },
): Promise<ReleaseCollection> {
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  assertThisConversion(invoice, record);
  if (!options?.acceptedMismatch) assertApprovedInvoice(invoice, record);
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
  if (invoice.status === 'paid') return reconcilePaidInvoice(record, invoice);
  let current = invoice;
  try {
    current = await finalizeHeldDraft(current, deps);
    if (current.status === 'paid') return reconcilePaidInvoice(record, current);
    if (current.status === 'open') current = await payWithApprovedMethod(record, current, deps);
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  if (current.status !== 'paid') return { ok: false, kind: 'unpaid', invoiceId: current.id };
  return reconcilePaidInvoice(record, current);
}

async function finalizeHeldDraft(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  if (invoice.status !== 'draft') return invoice;
  await deps.stripe.invoices.update(invoice.id, { auto_advance: false });
  return deps.stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
}

async function payWithApprovedMethod(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const method = approvedPaymentMethod(record);
  if (!method) {
    refuseConversion('card_required', 'Release has no approved card to charge.');
  }
  return deps.stripe.invoices.pay(
    invoice.id,
    { payment_method: method },
    { idempotencyKey: payKey(record, invoice.id) },
  );
}

function reconcilePaidInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
): ReleaseCollection {
  const paidWith = paymentMethodId(invoice);
  const approved = approvedPaymentMethod(record);
  if (!paidWith || paidWith !== approved) {
    refuseConversion(
      'invoice_method_mismatch',
      'The invoice was paid with a different card than the one this conversion approved.',
    );
  }
  return { ok: true, id: invoice.id, status: invoice.status };
}

function approvedPaymentMethod(record: ConversionRecord): string | undefined {
  return record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId ?? undefined;
}

function paymentMethodId(invoice: Stripe.Invoice): string | undefined {
  const paid = invoice as Stripe.Invoice & {
    payments?: {
      data?: { payment?: { payment_intent?: unknown; charge?: unknown } }[];
    };
  };
  const payments = paid.payments?.data ?? [];
  for (const entry of payments) {
    const method = methodOn(entry.payment?.payment_intent) ?? methodOn(entry.payment?.charge);
    if (method) return method;
  }
  const legacy = invoice as Stripe.Invoice & {
    payment_intent?: unknown;
    charge?: unknown;
  };
  return methodOn(legacy.payment_intent) ?? methodOn(legacy.charge);
}

function methodOn(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (!('payment_method' in value)) return undefined;
  const method = value.payment_method;
  if (typeof method === 'string' && method) return method;
  if (method && typeof method === 'object' && 'id' in method && typeof method.id === 'string') {
    return method.id;
  }
  return undefined;
}

async function sendEmailedInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<ReleaseCollection> {
  let current = invoice;
  if (current.status === 'draft') {
    await deps.stripe.invoices.update(current.id, { auto_advance: false });
    current = await deps.stripe.invoices.finalizeInvoice(current.id, { auto_advance: false });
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
  if (!customer || customer !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('wrong_customer', 'The invoice belongs to a different customer.');
  }
  const subscription = invoiceSubscriptionId(invoice);
  if (!subscription || subscription !== record.stripeSubscriptionId) {
    refuseConversion('invoice_not_held', "The invoice is not on this conversion's subscription.");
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
