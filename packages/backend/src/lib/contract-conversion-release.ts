// Release collects a card invoice or sends an emailed one.
//
// The live invoice is read again and has to belong to this conversion and
// match the approved amount. Auto-advance stays off. A card invoice is paid
// with the approved method. A decline is unpaid. A timeout is uncertain.
// Neither is recorded as released.

import type Stripe from 'stripe';

import { assertReleaseCard } from './contract-card-guard.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { assertClearExcept } from './contract-conversion-invoice-preflight.ts';
import {
  assertApprovedInvoice,
  invoiceMatchesApproved,
  loadInvoiceLines,
} from './contract-conversion-invoice-match.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import {
  assertSendWindow,
  ensureSendOperation,
  markInvoiceSent,
  markSendUncertain,
} from './contract-conversion-release-send.ts';
import {
  assertReviewedSnapshot,
  stillReviewed,
  type ReviewedInvoice,
} from './contract-conversion-release-review.ts';
import { allPayments, zeroDollarSettlement } from './contract-conversion-invoice-payments.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export type { ReviewedInvoice };

export type ReleaseCollection =
  | { ok: true; id: string; status: string | null }
  | { ok: false; kind: 'unpaid' | 'uncertain'; invoiceId: string };

export async function collectInvoiceForRelease(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  options?: { reviewed?: ReviewedInvoice },
): Promise<ReleaseCollection> {
  if (record.invoiceMismatch?.review === 'rejected') {
    refuseConversion(
      'invoice_rejected',
      'This invoice was rejected. Releasing it needs a new approval.',
    );
  }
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
    await assertReviewedSnapshot(invoice, reviewed, deps);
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
  if (invoice.status === 'paid') return reconcilePaidInvoice(record, invoice, deps, reviewed);
  let current = invoice;
  try {
    current = await stillReviewed(current, deps, reviewed);
    if (current.status === 'draft' && record.stripeSubscriptionId) {
      await assertClearExcept(record, record.stripeSubscriptionId, current.id, deps);
    }
    if (approvedReleaseCents(record, reviewed) === 0) {
      await assertOwnReleaseClaim(record, deps);
    }
    current = await finalizeHeldDraft(record, current, deps);
    current = await recheckAfterFinalize(record, current, deps, reviewed);
    if (current.status === 'paid') return reconcilePaidInvoice(record, current, deps, reviewed);
    if (current.status === 'open' && approvedReleaseCents(record, reviewed) === 0) {
      return reconcilePaidInvoice(record, current, deps, reviewed);
    }
    if (current.status === 'open') {
      if (record.stripeSubscriptionId) {
        await assertClearExcept(record, record.stripeSubscriptionId, current.id, deps);
      }
      await assertReleaseCard(record, deps);
      await assertOwnReleaseClaim(record, deps);
      current = await payWithApprovedMethod(record, current, deps);
    }
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  if (current.status !== 'paid') return { ok: false, kind: 'unpaid', invoiceId: current.id };
  return reconcilePaidInvoice(record, current, deps, reviewed);
}

async function finalizeHeldDraft(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  if (invoice.status !== 'draft') return invoice;
  await deps.stripe.invoices.update(invoice.id, { auto_advance: false });
  await assertOwnReleaseClaim(record, deps);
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
  reviewed: ReviewedInvoice | undefined,
): Promise<ReleaseCollection> {
  const retrieved = await deps.stripe.invoices.retrieve(invoice.id, {
    expand: ['payments.data.payment.payment_intent', 'payments.data.payment.charge'],
  });
  const expected = Number(
    reviewed?.amountCents ?? record.material.charges.firstInvoice.amountCents,
  );
  if (expected === 0) return zeroDollarSettlement(retrieved, deps);
  if (retrieved.status !== 'paid' || retrieved.amount_remaining !== 0) {
    refuseConversion('invoice_amount_mismatch', 'The invoice was not paid in full.');
  }
  const payments = await allPayments(retrieved, deps);
  const expanded = await expandPaymentIntents(
    { ...retrieved, payments: { data: payments } as Stripe.Invoice['payments'] },
    deps,
  );
  const entries = invoicePayments(expanded);
  const paidEntries = entries.filter((entry) => entry.status === 'paid');
  const [paidEntry] = paidEntries;
  if (paidEntries.length !== 1 || paidEntry?.amount_paid !== expected) {
    refuseConversion(
      'invoice_amount_mismatch',
      'The invoice was not paid by one succeeded payment for the approved amount.',
    );
  }
  const paid = succeededPayments({
    ...expanded,
    payments: { data: paidEntries },
  } as Stripe.Invoice);
  const [only] = paid;
  if (!only || only.method !== approvedPaymentMethod(record)) {
    refuseConversion(
      'invoice_method_mismatch',
      'The invoice was paid with a different card than the one this conversion approved.',
    );
  }
  if (only.amount !== expected) {
    refuseConversion(
      'invoice_amount_mismatch',
      'The paid amount does not match the approved amount.',
    );
  }
  return { ok: true, id: expanded.id, status: expanded.status };
}

function approvedReleaseCents(
  record: ConversionRecord,
  reviewed: ReviewedInvoice | undefined,
): number {
  return Number(reviewed?.amountCents ?? record.material.charges.firstInvoice.amountCents);
}

async function recheckAfterFinalize(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  reviewed: ReviewedInvoice | undefined,
): Promise<Stripe.Invoice> {
  const live = await deps.stripe.invoices.retrieve(invoice.id);
  if (reviewed) {
    await assertReviewedSnapshot(live, reviewed, deps);
    return live;
  }
  const lines = await loadInvoiceLines(live, deps);
  assertApprovedInvoice(live, record, lines);
  return live;
}

async function expandPaymentIntents(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const payments = invoicePayments(invoice);
  const data = [];
  for (const entry of payments) {
    const payment = { ...entry.payment };
    const intent = payment.payment_intent;
    if (typeof intent === 'string') {
      payment.payment_intent = await deps.stripe.paymentIntents.retrieve(intent);
    }
    const charge = payment.charge;
    if (typeof charge === 'string') {
      payment.charge = await deps.stripe.charges.retrieve(charge);
    }
    data.push({ ...entry, payment });
  }
  return { ...invoice, payments: { ...invoice.payments, data } } as Stripe.Invoice;
}

function approvedPaymentMethod(record: ConversionRecord): string | undefined {
  return record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId ?? undefined;
}

function succeededPayments(invoice: Stripe.Invoice): { method: string; amount: number }[] {
  const paid = [];
  for (const entry of invoicePayments(invoice)) {
    const one = paidFromEntry(entry);
    if (one) paid.push(one);
  }
  return paid;
}

function paidFromEntry(entry: {
  payment?: { payment_intent?: unknown; charge?: unknown };
}): { method: string; amount: number } | undefined {
  const intent = paymentObject(entry.payment?.payment_intent);
  if (intent) return paidIntent(intent);
  return paidCharge(paymentObject(entry.payment?.charge));
}

function paidIntent(intent: {
  status?: string;
  payment_method?: unknown;
}): { method: string; amount: number } | undefined {
  if (intent.status !== 'succeeded') return undefined;
  const method = methodOn(intent);
  const amount = numberField(intent, 'amount_received');
  if (!method || amount === undefined) return undefined;
  return { method, amount };
}

function paidCharge(
  charge: { status?: string; payment_method?: unknown } | undefined,
): { method: string; amount: number } | undefined {
  if (!charge || charge.status !== 'succeeded') return undefined;
  const method = methodOn(charge);
  const amount = numberField(charge, 'amount_captured');
  if (!method || amount === undefined) return undefined;
  return { method, amount };
}

function invoicePayments(invoice: Stripe.Invoice): {
  id?: string;
  status?: string;
  amount_paid?: number;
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
  if (current.status === 'draft' && record.stripeSubscriptionId) {
    await assertClearExcept(record, record.stripeSubscriptionId, current.id, deps);
  }
  if (approvedReleaseCents(record, reviewed) === 0) {
    await assertOwnReleaseClaim(record, deps);
  }
  if (current.status === 'draft') {
    await deps.stripe.invoices.update(current.id, { auto_advance: false });
    await assertOwnReleaseClaim(record, deps);
    current = await deps.stripe.invoices.finalizeInvoice(current.id, { auto_advance: false });
  }
  current = await recheckAfterFinalize(record, current, deps, reviewed);
  if (approvedReleaseCents(record, reviewed) === 0) {
    await reconcilePaidInvoice(record, current, deps, reviewed);
  }
  const operationId = await ensureSendOperation(record, current.id, deps);
  if (record.emailSendState === 'confirmed' || record.firstInvoice?.sentAt) {
    return { ok: true, id: current.id, status: current.status };
  }
  assertSendWindow(record, deps.clock?.() ?? deps.now);
  await markSendUncertain(record, deps);
  if (record.emailSendState !== 'uncertain' || record.emailSendOperationId !== operationId) {
    refuseConversion(
      'invoice_send_unreconciled',
      'The emailed invoice is not in an uncertain send that matches this operation.',
    );
  }
  try {
    if (record.stripeSubscriptionId) {
      await assertClearExcept(record, record.stripeSubscriptionId, current.id, deps);
    }
    await assertOwnReleaseClaim(record, deps);
    assertSendWindow(record, deps.clock?.() ?? deps.now);
    current = await deps.stripe.invoices.sendInvoice(current.id, {
      idempotencyKey: operationId,
    });
    await markInvoiceSent(record, current.id, deps);
  } catch (error) {
    const kind = paymentFailureKind(error);
    if (!kind) throw error;
    return { ok: false, kind, invoiceId: invoice.id };
  }
  return { ok: true, id: current.id, status: current.status };
}

async function assertOwnReleaseClaim(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (fresh?.invoiceMismatch?.review === 'rejected') {
    refuseConversion(
      'invoice_rejected',
      'This invoice was rejected. Releasing it needs a new approval.',
    );
  }
  const until = fresh?.releasingUntil;
  const now = deps.clock?.() ?? deps.now;
  const open = typeof until === 'string' && until >= now.toISOString();
  if (
    !fresh ||
    fresh.releasedAt ||
    !open ||
    fresh.releasingBy !== record.releasingBy ||
    fresh.releaseOperationId !== record.releaseOperationId ||
    fresh.firstInvoice?.waitingForRelease !== true
  ) {
    refuseConversion('release_not_ready', 'The release claim is no longer this attempt.');
  }
}

export async function keepApprovedCorrection(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  correction: NonNullable<ConversionRecord['approvedCorrection']>,
): Promise<void> {
  await clearPendingMismatch(record, deps, correction);
}

async function clearPendingMismatch(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  correction?: NonNullable<ConversionRecord['approvedCorrection']>,
): Promise<void> {
  const mismatch = record.invoiceMismatch;
  if (mismatch?.review !== 'pending') return;
  const kept = correction ?? approvedCorrection(mismatch);
  const cleared = await conversionStore(deps.dynamo, deps.billingTableName).clearInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    ...(kept ? { correction: kept } : {}),
  });
  if (!cleared) {
    refuseConversion('release_not_ready', 'The invoice review changed before release.');
  }
  if (kept) record.approvedCorrection = kept;
  delete record.invoiceMismatch;
  record.version += 1;
}

function approvedCorrection(
  mismatch: NonNullable<ConversionRecord['invoiceMismatch']>,
): ConversionRecord['approvedCorrection'] {
  if (!mismatch.currency || !mismatch.lineFingerprint || !mismatch.snapshotDigest) return undefined;
  return {
    invoiceId: mismatch.invoiceId,
    amountCents: mismatch.amountCents,
    currency: mismatch.currency,
    lineFingerprint: mismatch.lineFingerprint,
    snapshotDigest: mismatch.snapshotDigest,
  };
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
