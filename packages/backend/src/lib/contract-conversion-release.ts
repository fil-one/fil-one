// Release collects a card invoice or sends an emailed one.
//
// The live invoice is read again and has to belong to this conversion and
// match the approved amount. Auto-advance stays off. A card invoice is paid
// with the approved method. A decline is unpaid. A timeout is uncertain.
// Neither is recorded as released.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  assertApprovedInvoice,
  invoiceMatchesApproved,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface ReviewedInvoice {
  invoiceId: string;
  amountCents: string;
}

export type ReleaseCollection =
  | { ok: true; id: string; status: string | null }
  | { ok: false; kind: 'unpaid' | 'uncertain'; invoiceId: string };

export async function collectInvoiceForRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  options?: { reviewed?: ReviewedInvoice },
): Promise<ReleaseCollection> {
  const invoiceId = record.firstInvoice?.id;
  if (!invoiceId) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  assertThisConversion(invoice, record);
  await assertReleaseAmount(record, invoice, deps, options?.reviewed);
  await assertLiveSubscription(record, invoice, deps);
  if (record.material.terms.collectionMethod === 'charge_automatically') {
    return collectCardInvoice(record, invoice, deps, options?.reviewed);
  }
  return sendEmailedInvoice(record, invoice, deps, options?.reviewed);
}

async function assertReleaseAmount(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<void> {
  if (reviewed) {
    assertReviewedSnapshot(invoice, reviewed);
    return;
  }
  const lines = await loadInvoiceLines(invoice, deps);
  if (invoiceMatchesApproved(invoice, record, lines)) {
    await clearPendingMismatch(record, deps);
    return;
  }
  // A pending mismatch that appears after the release was allowed does not
  // become permission to pay a different amount.
  assertApprovedInvoice(invoice, record, lines);
}

async function collectCardInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<ReleaseCollection> {
  if (invoice.status === 'paid') return reconcilePaidInvoice(record, invoice, deps);
  let current = invoice;
  try {
    current = await finalizeHeldDraft(await stillReviewed(current, deps, reviewed), deps);
    if (current.status === 'paid') return reconcilePaidInvoice(record, current, deps);
    if (current.status === 'open') {
      current = await payWithApprovedMethod(
        record,
        await stillReviewed(current, deps, reviewed),
        deps,
      );
    }
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  if (current.status !== 'paid') return { ok: false, kind: 'unpaid', invoiceId: current.id };
  return reconcilePaidInvoice(record, current, deps);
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

async function reconcilePaidInvoice(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<ReleaseCollection> {
  const expanded = await withSucceededPayments(invoice, deps);
  const paid = succeededPayment(expanded);
  const approved = approvedPaymentMethod(record);
  if (!paid || paid.method !== approved) {
    refuseConversion(
      'invoice_method_mismatch',
      'The invoice was paid with a different card than the one this conversion approved.',
    );
  }
  const expected = expanded.amount_paid ?? expanded.amount_due;
  if (paid.amount !== undefined && expected !== undefined && paid.amount !== expected) {
    refuseConversion('invoice_amount_mismatch', 'The paid amount does not match the invoice.');
  }
  return { ok: true, id: expanded.id, status: expanded.status };
}

async function withSucceededPayments(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  if (!paymentsNeedExpand(invoice)) return invoice;
  const expanded = await deps.stripe.invoices.retrieve(invoice.id, {
    expand: ['payments.data.payment.payment_intent', 'payments.data.payment.charge'],
  });
  if (!paymentsNeedExpand(expanded)) return expanded;
  return expandPaymentIntents(expanded, deps);
}

function paymentsNeedExpand(invoice: Stripe.Invoice): boolean {
  const payments = invoicePayments(invoice);
  return payments.some((entry) => {
    const payment = entry.payment;
    return typeof payment?.payment_intent === 'string' || typeof payment?.charge === 'string';
  });
}

async function expandPaymentIntents(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const payments = invoicePayments(invoice);
  const data = [];
  for (const entry of payments) {
    const intent = entry.payment?.payment_intent;
    if (typeof intent !== 'string') {
      data.push(entry);
      continue;
    }
    const retrieved = await deps.stripe.paymentIntents.retrieve(intent);
    data.push({ ...entry, payment: { ...entry.payment, payment_intent: retrieved } });
  }
  return { ...invoice, payments: { ...invoice.payments, data } } as Stripe.Invoice;
}

function approvedPaymentMethod(record: ConversionRecord): string | undefined {
  return record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId ?? undefined;
}

function succeededPayment(
  invoice: Stripe.Invoice,
): { method: string; amount?: number } | undefined {
  for (const entry of invoicePayments(invoice)) {
    if (entry.status === 'canceled') continue;
    const paid = paidFromEntry(entry);
    if (paid) return paid;
  }
  const legacy = invoice as Stripe.Invoice & { payment_intent?: unknown; charge?: unknown };
  const method = methodOn(legacy.payment_intent) ?? methodOn(legacy.charge);
  return method ? { method } : undefined;
}

function paidFromEntry(entry: {
  payment?: { payment_intent?: unknown; charge?: unknown };
}): { method: string; amount?: number } | undefined {
  const intent = paymentObject(entry.payment?.payment_intent);
  if (intent) return paidIntent(intent);
  return paidCharge(paymentObject(entry.payment?.charge));
}

function paidIntent(intent: {
  status?: string;
  payment_method?: unknown;
}): { method: string; amount?: number } | undefined {
  if (!succeededStatus(intent.status)) return undefined;
  const method = methodOn(intent);
  if (!method) return undefined;
  return {
    method,
    amount: numberField(intent, 'amount_received') ?? numberField(intent, 'amount'),
  };
}

function paidCharge(
  charge: { status?: string; payment_method?: unknown } | undefined,
): { method: string; amount?: number } | undefined {
  if (!charge || charge.status === 'canceled' || charge.status === 'failed') return undefined;
  const method = methodOn(charge);
  if (!method) return undefined;
  return {
    method,
    amount: numberField(charge, 'amount') ?? numberField(charge, 'amount_captured'),
  };
}

function succeededStatus(status: string | undefined): boolean {
  return status !== 'canceled' && (!status || status === 'succeeded');
}

function invoicePayments(invoice: Stripe.Invoice): {
  status?: string;
  payment?: { payment_intent?: unknown; charge?: unknown };
}[] {
  const paid = invoice as Stripe.Invoice & {
    payments?: {
      data?: { status?: string; payment?: { payment_intent?: unknown; charge?: unknown } }[];
    };
  };
  return paid.payments?.data ?? [];
}

function paymentObject(value: unknown): { status?: string; payment_method?: unknown } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return value as { status?: string; payment_method?: unknown };
}

function numberField(value: object, key: string): number | undefined {
  if (!(key in value)) return undefined;
  const amount = (value as Record<string, unknown>)[key];
  return typeof amount === 'number' ? amount : undefined;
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
  reviewed: ReviewedInvoice | undefined,
): Promise<ReleaseCollection> {
  let current = await stillReviewed(invoice, deps, reviewed);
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

async function stillReviewed(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<Stripe.Invoice> {
  if (!reviewed) return invoice;
  const live = await deps.stripe.invoices.retrieve(invoice.id);
  assertReviewedSnapshot(live, reviewed);
  return live;
}

function assertReviewedSnapshot(invoice: Stripe.Invoice, reviewed: ReviewedInvoice): void {
  const amount = String(invoice.amount_due ?? '');
  const total =
    invoice.total === undefined || invoice.total === null ? amount : String(invoice.total);
  if (
    invoice.id !== reviewed.invoiceId ||
    amount !== reviewed.amountCents ||
    total !== reviewed.amountCents
  ) {
    refuseConversion(
      'invoice_changed',
      'The invoice changed after review. Review the current invoice before releasing it.',
    );
  }
}

async function clearPendingMismatch(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.invoiceMismatch?.review !== 'pending') return;
  const cleared = await conversionStore(deps.dynamo, deps.billingTableName).clearInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
  });
  if (!cleared) {
    refuseConversion('release_not_ready', 'The invoice review changed before release.');
  }
  delete record.invoiceMismatch;
  record.version += 1;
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
