import type Stripe from 'stripe';
import { describe, expect, it } from 'vitest';

import { adoptShapeMismatch } from './contract-conversion-steps.ts';
import type { PreviewMaterial } from './contract-conversion-material.ts';

const ANCHOR = '2027-01-01T15:00:00.000Z';
const NOW = new Date('2026-12-15T18:00:00.000Z');

function material(): PreviewMaterial {
  return {
    terms: {
      currency: 'usd',
      amountCents: '120000',
      billingCadence: 'monthly',
      collectionMethod: 'charge_automatically',
      daysUntilDue: null,
    },
    charges: { cancelAt: null, overageCentsPerTbMonth: '0' },
    snapshot: { storedStripeCustomerId: 'cus_any' },
    extras: { capTb: '10' },
    anchorAt: ANCHOR,
  } as PreviewMaterial;
}

function item(
  usage: 'licensed' | 'metered',
  overrides: Record<string, unknown> = {},
): Stripe.SubscriptionItem {
  return {
    id: usage,
    quantity: 1,
    price: {
      id: `price_${usage}`,
      currency: 'usd',
      unit_amount: usage === 'licensed' ? 120000 : 0,
      recurring: {
        interval: 'month',
        usage_type: usage,
        ...(usage === 'metered' ? { meter: 'mtr_any' } : {}),
      },
      ...overrides,
    },
  } as Stripe.SubscriptionItem;
}

function mismatch(
  subscription: Record<string, unknown> = {},
  items = [item('licensed'), item('metered')],
): string | undefined {
  return adoptShapeMismatch({
    subscription: {
      collection_method: 'charge_automatically',
      days_until_due: null,
      trial_end: null,
      cancel_at_period_end: false,
      cancel_at: null,
      customer: 'cus_any',
      billing_cycle_anchor: Math.floor(Date.parse(ANCHOR) / 1000),
      billing_mode: { type: 'flexible' },
      ...subscription,
    } as Stripe.Subscription,
    items,
    material: material(),
    meterId: 'mtr_any',
    now: NOW,
  });
}

describe('adoptShapeMismatch', () => {
  it('accepts a hand-built subscription that matches the approved terms', () => {
    expect(mismatch()).toBeUndefined();
  });

  it.each([
    ['customer', { customer: 'cus_other' }, undefined],
    ['anchor', { billing_cycle_anchor: 1 }, undefined],
    ['billing mode', { billing_mode: { type: 'classic' } }, undefined],
    ['quantity', {}, [item('licensed', {}), { ...item('metered'), quantity: 2 }]],
  ] as const)('reports %s when the adopted subscription differs', (reason, subscription, items) => {
    expect(mismatch(subscription, items ? [...items] : undefined)).toBe(reason);
  });

  it('reports the meter when the metered price is on a different meter', () => {
    const metered = item('metered');
    metered.price.recurring = {
      interval: 'month',
      usage_type: 'metered',
      meter: 'mtr_other',
    } as Stripe.Price.Recurring;
    expect(mismatch({}, [item('licensed'), metered])).toBe('meter');
  });
});
