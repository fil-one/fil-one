// Creates the contract subscription, or finds the one this conversion already
// created. A second run does not create another. Stripe must not already have
// invoiced it: this conversion writes its own first draft.

import type Stripe from 'stripe';

import { APPROVED_STOP_METADATA_KEY, isTaggedContractSibling } from './contract-billing.ts';
import { assertUsableDefaultCard } from './contract-card-guard.ts';
import { subscriptionBillingAnchor } from './contract-conversion-charges.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import { ensureContractPrices } from './contract-conversion-prices.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { CONTRACT_CONVERSION_METADATA_KEY, refuseConversion } from './contract-conversion-terms.ts';

export async function createSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await assertUsableDefaultCard(record, deps);
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const existing = await listSubscriptions(customerId, deps);
  const ours = existing.find((subscription) =>
    belongsToConversion(subscription, record.conversionId),
  );
  if (existing.some((subscription) => isTaggedContractSibling(subscription, ours?.id ?? ''))) {
    refuseConversion(
      'tagged_contract_sibling',
      'An open subscription is already tagged as a contract.',
    );
  }
  const prices = await ensureContractPrices(record, deps);
  record.feePriceId = prices.feePriceId;
  record.meteredPriceId = prices.overagePriceId;
  if (ours) {
    record.stripeSubscriptionId = ours.id;
    rememberItemIds(record, ours, prices);
    await assertCreatedSubscription(record, deps);
    await assertStripeDidNotInvoice(ours.id, deps);
    return;
  }
  const customer = await deps.stripe.customers.retrieve(customerId);
  const created = await deps.stripe.subscriptions.create(
    subscriptionParams(record, prices, userIdOf(customer)),
    { idempotencyKey: `contract-subscription-${record.conversionId}` },
  );
  record.stripeSubscriptionId = created.id;
  rememberItemIds(record, created, prices);
  await assertCreatedSubscription(record, deps);
  await assertStripeDidNotInvoice(created.id, deps);
}

/** The subscription Stripe stored has to be the one the approval described. */
export async function assertCreatedSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = record.stripeSubscriptionId;
  if (!subscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  const problem = createdShapeProblem(subscription, record);
  if (problem) {
    refuseConversion(
      'subscription_changed',
      `The new subscription does not match the approval (${problem}).`,
    );
  }
}

function createdShapeProblem(
  subscription: Stripe.Subscription,
  record: ConversionRecord,
): string | undefined {
  const terms = record.material.terms;
  const interval = terms.billingCadence === 'annual' ? 'year' : 'month';
  const fee = (subscription.items?.data ?? []).find(
    (item) => item.price?.recurring?.usage_type === 'licensed',
  );
  if (!fee || fee.price?.recurring?.interval !== interval) return 'interval';
  if ((fee.price?.recurring?.interval_count ?? 1) !== 1) return 'interval_count';
  if ((fee.quantity ?? 1) !== 1) return 'quantity';
  const anchor = unix(
    subscriptionBillingAnchor(
      record.material.anchorAt,
      terms.billingCadence,
      record.material.charges.nextAutomatic?.at ?? null,
    ),
  );
  if (subscription.billing_cycle_anchor !== anchor) return 'anchor';
  const expectedCancel = record.material.charges.cancelAt
    ? unix(record.material.charges.cancelAt)
    : null;
  if ((subscription.cancel_at ?? null) !== expectedCancel) return 'cancel_at';
  return undefined;
}

function rememberItemIds(
  record: ConversionRecord,
  subscription: Stripe.Subscription,
  prices: { feePriceId: string; overagePriceId: string },
): void {
  for (const item of subscription.items?.data ?? []) {
    if (item.price?.id === prices.feePriceId) record.feeSubscriptionItemId = item.id;
    if (item.price?.id === prices.overagePriceId) record.meteredSubscriptionItemId = item.id;
  }
}

export async function findConversionSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription | undefined> {
  const existing = await listSubscriptions(record.material.snapshot.storedStripeCustomerId, deps);
  return existing.find((subscription) => belongsToConversion(subscription, record.conversionId));
}

export function approvedStopMetadata(record: ConversionRecord): Record<string, string> {
  const cancelAt = record.material.charges.cancelAt;
  if (!cancelAt) return {};
  return { [APPROVED_STOP_METADATA_KEY]: String(unix(cancelAt)) };
}

function belongsToConversion(subscription: Stripe.Subscription, conversionId: string): boolean {
  if (subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY] !== conversionId) return false;
  return subscription.status !== 'canceled' && subscription.status !== 'incomplete_expired';
}

function userIdOf(customer: Stripe.Customer | Stripe.DeletedCustomer): string | undefined {
  if (customer.deleted) return undefined;
  const userId = customer.metadata?.userId;
  return typeof userId === 'string' && userId ? userId : undefined;
}

function subscriptionParams(
  record: ConversionRecord,
  prices: { feePriceId: string; overagePriceId: string },
  userId: string | undefined,
): Record<string, unknown> {
  const terms = record.material.terms;
  return {
    customer: record.material.snapshot.storedStripeCustomerId,
    items: [{ price: prices.feePriceId }, { price: prices.overagePriceId }],
    collection_method: terms.collectionMethod,
    ...(terms.daysUntilDue !== null ? { days_until_due: terms.daysUntilDue } : {}),
    billing_cycle_anchor: unix(
      subscriptionBillingAnchor(
        record.material.anchorAt,
        terms.billingCadence,
        record.material.charges.nextAutomatic?.at ?? null,
      ),
    ),
    proration_behavior: 'none',
    automatic_tax: { enabled: false },
    payment_behavior: 'allow_incomplete',
    billing_mode: { type: 'flexible' },
    metadata: {
      [CONTRACT_CONVERSION_METADATA_KEY]: record.conversionId,
      orgId: record.orgId,
      ...(userId ? { userId } : {}),
      ...approvedStopMetadata(record),
    },
    ...(record.material.charges.cancelAt
      ? { cancel_at: unix(record.material.charges.cancelAt) }
      : {}),
  };
}

async function listSubscriptions(
  customerId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription[]> {
  return collectStripePages((startingAfter) =>
    deps.stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
}

async function assertStripeDidNotInvoice(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.latest_invoice) {
    refuseConversion(
      'stripe_already_invoiced',
      'Stripe already invoiced the new subscription. The conversion stopped before creating its own draft.',
    );
  }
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
      if (invoiceSubscriptionId(full) === subscriptionId) {
        refuseConversion(
          'stripe_already_invoiced',
          'Stripe already has an open or paid invoice on the new subscription.',
        );
      }
    }
  }
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
