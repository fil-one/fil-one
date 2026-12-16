// The hand-built subscription has to match the approved terms before adopt
// commits it. A mismatch names the field that differs.

import type Stripe from 'stripe';

import type { PreviewMaterial } from './contract-conversion-material.ts';
import {
  feePriceMatches,
  includedUnits,
  overagePriceMatches,
  type ReusablePrice,
} from './contract-conversion-prices.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

export function adoptShapeMismatch(input: {
  subscription: Stripe.Subscription;
  items: Stripe.SubscriptionItem[];
  material: PreviewMaterial;
  meterId: string;
  now: Date;
  /** After customer_updates, tax is off. Before that step, either value is the lost checkpoint. */
  automaticTax?: boolean | 'either';
}): string | undefined {
  const { subscription, material, now } = input;
  const pinned = pinnedPayment(subscription);
  if (pinned) return pinned;
  const basic = adoptionMismatch(subscription, material.terms, material.charges.cancelAt, now);
  if (basic) return basic;
  const approved = approvedTargetMismatch(subscription, material, input.automaticTax);
  if (approved) return approved;
  if (customerIdOf(subscription.customer) !== material.snapshot.storedStripeCustomerId) {
    return 'customer';
  }
  if (subscription.billing_cycle_anchor !== unix(material.anchorAt)) return 'anchor';
  const billingMode = (subscription as { billing_mode?: { type?: string } }).billing_mode;
  if (billingMode?.type !== 'flexible') return 'billing mode';
  return itemMismatch(input);
}

function itemMismatch(input: {
  items: Stripe.SubscriptionItem[];
  material: PreviewMaterial;
  meterId: string;
}): string | undefined {
  if (input.items.length !== 2) return 'items';
  const licensed = input.items.filter((item) => item.price?.recurring?.usage_type === 'licensed');
  const metered = input.items.filter((item) => item.price?.recurring?.usage_type === 'metered');
  if (licensed.length !== 1 || metered.length !== 1) return 'items';
  const licensedItem = licensed[0];
  const meteredItem = metered[0];
  if (!licensedItem || !meteredItem) return 'items';
  if ((licensedItem.quantity ?? 1) !== 1 || (meteredItem.quantity ?? 1) !== 1) return 'quantity';
  const priced = { material: input.material } as ConversionRecord;
  if (!feePriceMatches(priceOf(licensedItem), priced)) return 'fee';
  const meteredPrice = priceOf(meteredItem);
  if (!overagePriceMatches(meteredPrice, priced, input.meterId)) {
    return overageMismatch(meteredPrice, input.material, input.meterId);
  }
  return undefined;
}

function overageMismatch(price: ReusablePrice, material: PreviewMaterial, meterId: string): string {
  const rate = material.charges.overageCentsPerTbMonth;
  const tier = price.tiers?.[0];
  if (rate !== '0' && tier?.up_to !== includedUnits(material.extras.capTb)) return 'cap';
  if (price.recurring?.meter !== meterId) return 'meter';
  return 'overage';
}

function priceOf(item: Stripe.SubscriptionItem): ReusablePrice {
  const price = item.price;
  return {
    id: price?.id ?? '',
    currency: price?.currency,
    unit_amount: price?.unit_amount,
    billing_scheme: price?.billing_scheme,
    tiers_mode: price?.tiers_mode,
    tiers: price?.tiers?.map((tier) => ({
      up_to: tier.up_to,
      unit_amount: tier.unit_amount,
      unit_amount_decimal:
        tier.unit_amount_decimal == null ? null : String(tier.unit_amount_decimal),
      flat_amount: tier.flat_amount,
      flat_amount_decimal:
        tier.flat_amount_decimal == null ? null : String(tier.flat_amount_decimal),
    })),
    recurring: price?.recurring
      ? {
          interval: price.recurring.interval,
          interval_count: price.recurring.interval_count ?? 1,
          usage_type: price.recurring.usage_type,
          meter: typeof price.recurring.meter === 'string' ? price.recurring.meter : null,
        }
      : null,
  };
}

function pinnedPayment(subscription: Stripe.Subscription): string | undefined {
  const shaped = subscription as Stripe.Subscription & {
    default_source?: string | { id?: string } | null;
  };
  if (shaped.default_payment_method) return 'default_payment_method';
  if (shaped.default_source) return 'default_source';
  return undefined;
}

function customerIdOf(value: unknown): string | undefined {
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

export function adoptionMismatch(
  subscription: Stripe.Subscription,
  terms: { collectionMethod: string; daysUntilDue: number | null },
  cancelAt: string | null,
  now: Date,
): string | undefined {
  if (subscription.collection_method !== terms.collectionMethod) return 'collection method';
  if (
    terms.collectionMethod === 'send_invoice' &&
    subscription.days_until_due !== terms.daysUntilDue
  ) {
    return 'days_until_due';
  }
  if (subscription.trial_end && subscription.trial_end * 1000 > now.getTime()) return 'trial';
  if (subscription.pause_collection) return 'pause_collection';
  if (hasDiscount(subscription)) return 'discounts';
  if (subscription.cancel_at_period_end) return 'cancel_at_period_end';
  const actual = subscription.cancel_at ?? null;
  const approved = cancelAt == null ? null : Math.floor(Date.parse(cancelAt) / 1000);
  if (actual !== approved) return 'cancel_at';
  return undefined;
}

function approvedTargetMismatch(
  subscription: Stripe.Subscription,
  material: PreviewMaterial,
  automaticTax: boolean | 'either' | undefined,
): string | undefined {
  const target = material.tax?.target;
  if (!target) return undefined;
  if (automaticTax !== 'either') {
    const expected = automaticTax ?? target.automaticTaxEnabled;
    if ((subscription.automatic_tax?.enabled === true) !== expected) return 'tax';
  }
  if (target.status !== null && subscription.status !== target.status) return 'status';
  return undefined;
}

function hasDiscount(subscription: Stripe.Subscription): boolean {
  const discounts = subscription.discounts;
  if (Array.isArray(discounts) && discounts.length > 0) return true;
  return (subscription.items?.data ?? []).some((item) => {
    const itemDiscounts = item.discounts;
    return Array.isArray(itemDiscounts) && itemDiscounts.length > 0;
  });
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
