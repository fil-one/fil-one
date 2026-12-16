// Creates the contract subscription, or finds the one this conversion already
// created. A second run does not create another. A stub month writes its own
// first draft. A full first period holds Stripe's cycle invoice instead.

import type Stripe from 'stripe';

import { APPROVED_STOP_METADATA_KEY, isTaggedContractSibling } from './contract-billing.ts';
import { assertUsableDefaultCard } from './contract-card-guard.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import { listExpandedSubscriptionItems } from './contract-conversion-subscription-items.ts';
import {
  activeMeterId,
  ensureContractPrices,
  overagePriceMatches,
  type ReusablePrice,
} from './contract-conversion-prices.ts';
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
    await assertStripeDidNotInvoice(record, ours.id, deps);
    return;
  }
  const customer = await deps.stripe.customers.retrieve(customerId);
  const now = deps.clock?.() ?? deps.now;
  if (Date.parse(record.material.anchorAt) < now.getTime()) {
    refuseConversion(
      'anchor_passed',
      'The stored billing anchor has passed. Preview again before applying.',
    );
  }
  assertAnchorReachable(record, now);
  const created = await deps.stripe.subscriptions.create(
    subscriptionParams(record, prices, userIdOf(customer)),
    { idempotencyKey: `contract-subscription-${record.conversionId}` },
  );
  record.stripeSubscriptionId = created.id;
  rememberItemIds(record, created, prices);
  await assertCreatedSubscription(record, deps);
  await assertStripeDidNotInvoice(record, created.id, deps);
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
  const retrieved = await deps.stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['items.data.price.tiers'],
  });
  const subscription = await subscriptionWithItems(retrieved, deps);
  const meterId = await activeMeterId(deps);
  const problem = createdShapeProblem(subscription, record, meterId);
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
  meterId: string,
): string | undefined {
  return (
    createdHeaderProblem(subscription, record) ??
    createdLiveProblem(subscription, record) ??
    createdItemProblem(subscription, record, meterId)
  );
}

function createdLiveProblem(
  subscription: Stripe.Subscription,
  record: ConversionRecord,
): string | undefined {
  if (subscription.cancel_at_period_end) return 'cancel_at_period_end';
  if (subscription.status !== 'active') return 'status';
  if (subscription.billing_mode?.type !== 'flexible') return 'billing_mode';
  if (subscription.default_source) return 'default_source';
  if (subscription.pause_collection) return 'pause';
  if (subscription.trial_end) return 'trial';
  const terms = record.material.terms;
  if (
    terms.collectionMethod === 'send_invoice' &&
    subscription.days_until_due !== terms.daysUntilDue
  ) {
    return 'days_until_due';
  }
  return undefined;
}

async function subscriptionWithItems(
  subscription: Stripe.Subscription,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription> {
  const page = subscription.items;
  if (!page || typeof page.has_more !== 'boolean') refuseItems();
  if (!page.has_more) return subscription;
  try {
    const items = await listExpandedSubscriptionItems(subscription.id, deps);
    return { ...subscription, items: { ...page, data: items, has_more: false } };
  } catch (error) {
    if (error instanceof UnreadableStripePage) refuseItems();
    throw error;
  }
}

function refuseItems(): never {
  refuseConversion('subscription_changed', 'The subscription items could not be read.');
}

function createdHeaderProblem(
  subscription: Stripe.Subscription,
  record: ConversionRecord,
): string | undefined {
  const terms = record.material.terms;
  if (idOf(subscription.customer) !== record.material.snapshot.storedStripeCustomerId) {
    return 'customer';
  }
  if (subscription.collection_method !== terms.collectionMethod) return 'collection';
  if (subscription.default_payment_method) return 'pinned_method';
  if (hasDiscount(subscription)) return 'discount';
  if (subscription.billing_cycle_anchor !== unix(record.material.anchorAt)) return 'anchor';
  const expectedCancel = record.material.charges.cancelAt
    ? unix(record.material.charges.cancelAt)
    : null;
  if ((subscription.cancel_at ?? null) !== expectedCancel) return 'cancel_at';
  return undefined;
}

function createdItemProblem(
  subscription: Stripe.Subscription,
  record: ConversionRecord,
  meterId: string,
): string | undefined {
  const items = subscription.items?.data ?? [];
  if (subscription.items?.has_more || items.length !== 2) return 'items';
  const fee = items.find((item) => item.price?.recurring?.usage_type === 'licensed');
  const meter = items.find((item) => item.price?.recurring?.usage_type === 'metered');
  return licensedProblem(fee, record) ?? meteredProblem(meter, record, meterId);
}

function licensedProblem(
  fee: Stripe.SubscriptionItem | undefined,
  record: ConversionRecord,
): string | undefined {
  const interval = record.material.terms.billingCadence === 'annual' ? 'year' : 'month';
  if (!fee || fee.price?.id !== record.feePriceId) return 'fee_price';
  if (fee.price?.unit_amount !== Number(record.material.charges.periodFeeCents))
    return 'fee_amount';
  if (fee.price?.recurring?.interval !== interval) return 'interval';
  if ((fee.price?.recurring?.interval_count ?? 1) !== 1) return 'interval_count';
  if ((fee.quantity ?? 1) !== 1) return 'quantity';
  return undefined;
}

function meteredProblem(
  meter: Stripe.SubscriptionItem | undefined,
  record: ConversionRecord,
  meterId: string,
): string | undefined {
  if (!meter || meter.price?.id !== record.meteredPriceId) return 'meter_price';
  const recurring = meter.price.recurring;
  if (recurring?.interval !== 'month') return 'meter_interval';
  if ((recurring.interval_count ?? 1) !== 1) return 'meter_interval_count';
  const meterOnPrice = idOf(recurring.meter);
  if (meterOnPrice !== meterId) return 'meter';
  if (!overagePriceMatches(reusableMeterPrice(meter.price), record, meterId)) return 'meter_rate';
  return undefined;
}

function reusableMeterPrice(price: Stripe.Price): ReusablePrice {
  return {
    id: price.id,
    currency: price.currency,
    unit_amount: price.unit_amount,
    unit_amount_decimal:
      price.unit_amount_decimal == null ? null : String(price.unit_amount_decimal),
    billing_scheme: price.billing_scheme,
    tiers_mode: price.tiers_mode,
    tiers: price.tiers?.map((tier) => ({
      up_to: tier.up_to,
      unit_amount: tier.unit_amount,
      unit_amount_decimal:
        tier.unit_amount_decimal == null ? null : String(tier.unit_amount_decimal),
      flat_amount: tier.flat_amount,
      flat_amount_decimal:
        tier.flat_amount_decimal == null ? null : String(tier.flat_amount_decimal),
    })),
    recurring: price.recurring
      ? {
          interval: price.recurring.interval,
          interval_count: price.recurring.interval_count,
          usage_type: price.recurring.usage_type,
          meter: idOf(price.recurring.meter),
        }
      : null,
  };
}

function hasDiscount(subscription: Stripe.Subscription): boolean {
  const discounts = subscription.discounts;
  if (Array.isArray(discounts) && discounts.length > 0) return true;
  return (subscription.items?.data ?? []).some((item) => {
    const itemDiscounts = item.discounts;
    return Array.isArray(itemDiscounts) && itemDiscounts.length > 0;
  });
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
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
    billing_cycle_anchor: unix(record.material.anchorAt),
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
  try {
    return await collectStripePages((startingAfter) =>
      deps.stripe.subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('stripe_page_incomplete', 'The customer subscriptions could not be read.');
    }
    throw error;
  }
}

async function assertStripeDidNotInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  // A full period holds Stripe's own cycle draft. Any other invoice stops us.
  if (subscription.latest_invoice && record.material.charges.firstInvoiceKind !== 'full_period') {
    refuseConversion(
      'stripe_already_invoiced',
      'Stripe already invoiced the new subscription. The conversion stopped before creating its own draft.',
    );
  }
  for (const status of ['open', 'paid'] as const) {
    let listed;
    try {
      listed = await collectStripePages((startingAfter) =>
        deps.stripe.invoices.list({
          subscription: subscriptionId,
          status,
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof UnreadableStripePage) {
        refuseConversion('stripe_page_incomplete', 'The subscription invoices could not be read.');
      }
      throw error;
    }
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

function assertAnchorReachable(record: ConversionRecord, now: Date): void {
  const limit = new Date(now);
  limit.setUTCMonth(limit.getUTCMonth() + 1);
  if (Date.parse(record.material.anchorAt) > limit.getTime()) {
    refuseConversion('anchor_too_far', 'The billing anchor is past the next natural billing date.');
  }
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
