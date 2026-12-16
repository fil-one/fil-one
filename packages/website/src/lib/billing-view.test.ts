import { describe, it, expect } from 'vitest';
import {
  PlanId,
  SubscriptionStatus,
  TB_BYTES,
  TRIAL_EGRESS_LIMIT,
  TRIAL_STORAGE_LIMIT,
} from '@filone/shared';
import type { Subscription } from '@filone/shared';

import { formatDate, formatMonthDay } from './time.js';

import {
  billingPeriodRange,
  costDisclosure,
  daysLeftLabel,
  discountLabel,
  estimateDiscountNote,
  getAppliedDiscounts,
  getCardBrandName,
  getDiscountedRateCents,
  storageCostCents,
  allowsPaymentMethodChange,
  paymentMethodSavedMessage,
  paymentPosture,
  planTitle,
  pricingLine,
  showsSalesPitch,
  statusBadge,
  timelineLine,
  usageLimits,
} from './billing-view.js';

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    planId: PlanId.PayAsYouGo,
    status: SubscriptionStatus.Active,
    ...overrides,
  };
}

/** The self-serve price as `get-billing` reports it. */
const SELF_SERVE = { pricePerTbCents: 499, monthlyMinimumCents: 499 };

/** A negotiated volume deal: a name, a floor, and no single per-TB rate. */
const CONTRACTED = { planName: 'Business', monthlyMinimumCents: 250_000 };

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

describe('planTitle', () => {
  it('uses the name Stripe reports, which is what the contract calls it', () => {
    expect(planTitle(subscription({ planName: 'Business' }))).toBe('Business');
  });

  it('names the state, then the plan, when Stripe reported no product', () => {
    expect(planTitle(subscription({ status: SubscriptionStatus.Trialing }))).toBe('Free trial');
    expect(planTitle(subscription({ status: SubscriptionStatus.Inactive }))).toBe('No plan');
    expect(planTitle(subscription())).toBe('Pay as you go');
  });

  it('falls back to a plan somebody is on rather than to "Unknown"', () => {
    // The Dashboard printed "Unknown" for a planId it did not recognise. A label
    // the console cannot fill is still a plan being paid for.
    expect(planTitle(subscription({ planId: 'enterprise' as PlanId }))).toBe('Your plan');
  });

  it('says "Free trial" even when Stripe already named the price it trials into', () => {
    // Stripe attaches the eventual paid price's product name to a trialing
    // subscription too — showing that name here would call an account that
    // has committed to nothing and holds no card on file by the name of a
    // plan it is not yet on.
    expect(
      planTitle(subscription({ status: SubscriptionStatus.Trialing, planName: 'Business' })),
    ).toBe('Free trial');
  });
});

describe('pricingLine', () => {
  it('states the rate, and only the rate', () => {
    // The minimum is deliberately not here: it reads as a second price, and it
    // is said where it actually bites, on the estimate.
    expect(pricingLine(subscription(SELF_SERVE))).toBe('$4.99/TB per month');
    expect(pricingLine(subscription({ pricePerTbCents: 499 }))).toBe('$4.99/TB per month');
  });

  it('says so plainly rather than inventing a rate', () => {
    // The case this whole module exists for: a volume deal has no single per-TB
    // number, so the console must not print one.
    expect(pricingLine(subscription(CONTRACTED))).toBe('Custom pricing');
    expect(pricingLine(subscription({ planName: 'Business' }))).toBe('Custom pricing');
  });

  it('says nothing while trialing, even with a rate already attached', () => {
    // Nobody is charged that rate yet, and the trial usage card already
    // states the storage/egress limits — repeating either here is redundant
    // at best and, for the rate, reads as a bill that has not started.
    expect(pricingLine(subscription({ status: SubscriptionStatus.Trialing }))).toBe('');
    expect(
      pricingLine(subscription({ status: SubscriptionStatus.Trialing, pricePerTbCents: 499 })),
    ).toBe('');
  });

  it('states the discounted rate when a recurring percentage comes off it', () => {
    const discounted = subscription({
      ...SELF_SERVE,
      discounts: [{ duration: 'forever', percentOff: 20 }],
    });
    expect(pricingLine(discounted)).toBe('$3.99/TB per month');
  });

  it('describes what an inactive account needs', () => {
    expect(pricingLine(subscription({ status: SubscriptionStatus.Inactive }))).toBe(
      'Choose a plan to start storing data',
    );
  });
});

describe('timelineLine', () => {
  it('counts down the trial, and says so on its last day — with no "Trial" subject', () => {
    // The plan name and the pill beside it already say it's a trial; this
    // line's job is only the deadline.
    expect(
      timelineLine(
        subscription({ status: SubscriptionStatus.Trialing, trialEndsAt: daysFromNow(12) }),
      ),
    ).toBe('Ends in 12 days');
    expect(
      timelineLine(
        subscription({ status: SubscriptionStatus.Trialing, trialEndsAt: daysFromNow(0) }),
      ),
    ).toBe('Ends today');
  });

  it('counts down the grace period', () => {
    expect(
      timelineLine(
        subscription({
          status: SubscriptionStatus.GracePeriod,
          gracePeriodEndsAt: daysFromNow(1),
        }),
      ),
    ).toBe('Access ends in 1 day');
  });

  it('gives a healthy subscription its renewal date', () => {
    expect(timelineLine(subscription({ currentPeriodEnd: '2026-09-12T00:00:00Z' }))).toMatch(
      /^Renews /,
    );
  });

  it('says nothing rather than guessing when there is no date', () => {
    expect(timelineLine(subscription())).toBeNull();
  });
});

describe('billingPeriodRange', () => {
  it('states the year once, at the far end', () => {
    expect(
      billingPeriodRange(
        subscription({
          currentPeriodStart: '2026-03-15T00:00:00Z',
          currentPeriodEnd: '2026-04-14T00:00:00Z',
        }),
      ),
    ).toMatch(/^\w{3} \d+ – \w{3} \d+, 2026$/);
  });

  it('keeps both years when the period crosses one', () => {
    expect(
      billingPeriodRange(
        subscription({
          currentPeriodStart: '2025-12-15T00:00:00Z',
          currentPeriodEnd: '2026-01-14T00:00:00Z',
        }),
      ),
    ).toMatch(/^\w{3} \d+, 2025 – \w{3} \d+, 2026$/);
  });

  it('gives nothing when only one end is known', () => {
    // Half a range does not say what it counts from, and the missing end is not
    // something to work out by subtracting a month.
    expect(
      billingPeriodRange(subscription({ currentPeriodEnd: '2026-09-12T00:00:00Z' })),
    ).toBeNull();
    expect(
      billingPeriodRange(subscription({ currentPeriodStart: '2026-08-12T00:00:00Z' })),
    ).toBeNull();
    expect(billingPeriodRange(subscription())).toBeNull();
  });
});

describe('daysLeftLabel', () => {
  it('counts what is left of the period', () => {
    expect(daysLeftLabel(subscription({ currentPeriodEnd: daysFromNow(20) }))).toBe('20 days left');
    expect(daysLeftLabel(subscription({ currentPeriodEnd: daysFromNow(1) }))).toBe('1 day left');
  });

  it('says the period ends today rather than counting no days', () => {
    expect(daysLeftLabel(subscription({ currentPeriodEnd: daysFromNow(0) }))).toBe('Ends today');
  });

  it('says nothing without an end date', () => {
    expect(daysLeftLabel(subscription())).toBeNull();
  });
});

describe('storageCostCents', () => {
  it('gives the storage line its own share of the bill', () => {
    // 3 TB at $4.99 a TB, so the breakdown adds up to the total beside it.
    expect(storageCostCents(subscription(SELF_SERVE), 3 * TB_BYTES)).toBe(1497);
  });

  it('gives nothing where no rate was reported', () => {
    expect(storageCostCents(subscription(CONTRACTED), 40 * TB_BYTES)).toBeNull();
  });

  it('gives nothing while nothing is being billed', () => {
    expect(
      storageCostCents(
        subscription({ ...SELF_SERVE, status: SubscriptionStatus.Trialing }),
        TB_BYTES,
      ),
    ).toBeNull();
  });
});

describe('costDisclosure', () => {
  it('estimates from the reported rate', () => {
    expect(costDisclosure(subscription(SELF_SERVE), 3 * TB_BYTES)).toEqual({
      kind: 'estimate',
      cents: 1497,
      minimumApplied: false,
      discounted: false,
    });
  });

  it('holds the estimate at the monthly minimum, and says the floor is doing the work', () => {
    expect(costDisclosure(subscription(SELF_SERVE), 0)).toEqual({
      kind: 'estimate',
      cents: 499,
      minimumApplied: true,
      discounted: false,
    });
  });

  it('takes a percentage discount off the estimate', () => {
    const discounts = [{ duration: 'forever' as const, percentOff: 20 }];
    expect(costDisclosure(subscription({ ...SELF_SERVE, discounts }), 3 * TB_BYTES)).toEqual({
      kind: 'estimate',
      cents: 1198,
      minimumApplied: false,
      discounted: true,
    });
  });

  it('takes a discount off the monthly minimum when the minimum is what is billed', () => {
    const discounts = [{ duration: 'once' as const, amountOffCents: 100 }];
    expect(costDisclosure(subscription({ ...SELF_SERVE, discounts }), 0)).toEqual({
      kind: 'estimate',
      cents: 399,
      minimumApplied: true,
      discounted: true,
    });
  });

  it('applies each discount to what the one before it left', () => {
    const discounts = [
      { duration: 'forever' as const, amountOffCents: 100 },
      { duration: 'forever' as const, percentOff: 50 },
    ];
    // 1000 less 100 is 900, then 50% off is 450. Taking the 50% off the
    // original 1000 instead would give 400.
    expect(
      costDisclosure(subscription({ pricePerTbCents: 1000, discounts }), TB_BYTES),
    ).toMatchObject({ cents: 450 });
  });

  it('estimates nothing owed, never a credit, when a fixed discount exceeds the bill', () => {
    const discounts = [{ duration: 'once' as const, amountOffCents: 10_000 }];
    expect(costDisclosure(subscription({ ...SELF_SERVE, discounts }), 0)).toMatchObject({
      cents: 0,
    });
  });

  it('refuses to estimate a contracted bill', () => {
    expect(costDisclosure(subscription(CONTRACTED), 40 * TB_BYTES)).toEqual({ kind: 'agreement' });
  });

  it('says nothing at all when nothing is being billed', () => {
    for (const status of [
      SubscriptionStatus.Trialing,
      SubscriptionStatus.Canceled,
      SubscriptionStatus.Inactive,
    ]) {
      expect(costDisclosure(subscription({ ...SELF_SERVE, status }), TB_BYTES)).toEqual({
        kind: 'none',
      });
    }
  });

  it('still owes a past-due account its estimate: the usage happened', () => {
    expect(
      costDisclosure(subscription({ ...SELF_SERVE, status: SubscriptionStatus.PastDue }), TB_BYTES),
    ).toMatchObject({ kind: 'estimate' });
  });
});

describe('usageLimits', () => {
  it('gives a trial the default caps when the account has no overrides', () => {
    expect(usageLimits(SubscriptionStatus.Trialing)).toStrictEqual({
      storageLimitBytes: TRIAL_STORAGE_LIMIT,
      egressLimitBytes: TRIAL_EGRESS_LIMIT,
    });
  });

  it('gives a trial the caps stored for that account', () => {
    expect(
      usageLimits(SubscriptionStatus.Trialing, {
        trialStorageLimitBytes: 5 * TB_BYTES,
        trialEgressLimitBytes: 500_000_000_000,
      }),
    ).toStrictEqual({
      storageLimitBytes: 5 * TB_BYTES,
      egressLimitBytes: 500_000_000_000,
    });
  });

  it('keeps the default for the trial cap the account does not override', () => {
    expect(
      usageLimits(SubscriptionStatus.Trialing, { trialStorageLimitBytes: 5 * TB_BYTES }),
    ).toStrictEqual({
      storageLimitBytes: 5 * TB_BYTES,
      egressLimitBytes: TRIAL_EGRESS_LIMIT,
    });
  });

  it('gives a paid plan no ceiling, so nothing draws a bar against a made-up one', () => {
    expect(usageLimits(SubscriptionStatus.Active)).toStrictEqual({
      storageLimitBytes: null,
      egressLimitBytes: null,
    });
  });

  it('gives a paid plan no ceiling even when the account has trial cap overrides', () => {
    expect(
      usageLimits(SubscriptionStatus.Active, {
        trialStorageLimitBytes: 5 * TB_BYTES,
        trialEgressLimitBytes: 5 * TB_BYTES,
      }),
    ).toStrictEqual({
      storageLimitBytes: null,
      egressLimitBytes: null,
    });
  });
});

describe('showsSalesPitch', () => {
  it('offers sales to accounts that have not bought yet', () => {
    expect(showsSalesPitch(SubscriptionStatus.Trialing)).toBe(true);
    expect(showsSalesPitch(SubscriptionStatus.Inactive)).toBe(true);
  });

  it('does not pitch a plan at somebody already paying for one', () => {
    expect(showsSalesPitch(SubscriptionStatus.Active)).toBe(false);
    expect(showsSalesPitch(SubscriptionStatus.PastDue)).toBe(false);
    expect(showsSalesPitch(SubscriptionStatus.GracePeriod)).toBe(false);
    expect(showsSalesPitch(SubscriptionStatus.Canceled)).toBe(false);
  });
});

describe('paymentPosture', () => {
  const card = { id: 'pm_1', last4: '4242', brand: 'visa', expMonth: 7, expYear: 2031 };

  it('reads a card as a card', () => {
    expect(paymentPosture({ subscription: subscription(), paymentMethod: card })).toBe('card');
  });

  it('reads a billed account with no card as invoiced, not as broken', () => {
    expect(paymentPosture({ subscription: subscription(CONTRACTED) })).toBe('invoiced');
  });

  it('asks a trial for a card, because it will need one', () => {
    expect(
      paymentPosture({ subscription: subscription({ status: SubscriptionStatus.Trialing }) }),
    ).toBe('needs-card');
  });
});

describe('statusBadge', () => {
  it.each([
    SubscriptionStatus.Active,
    SubscriptionStatus.Manual,
    SubscriptionStatus.Trialing,
    SubscriptionStatus.Inactive,
  ])('shows no pill for a %s plan, which needs no attention', (status) => {
    expect(statusBadge(status)).toBeNull();
  });

  it.each([
    [SubscriptionStatus.PastDue, { label: 'Payment failed', tone: 'amber' }],
    [SubscriptionStatus.GracePeriod, { label: 'Grace period', tone: 'amber' }],
    [SubscriptionStatus.Canceled, { label: 'Canceled', tone: 'red' }],
  ])('shows a pill for a %s plan, which needs attention', (status, badge) => {
    expect(statusBadge(status)).toStrictEqual(badge);
  });

  it('reads past due as a payment problem, not as a cancellation', () => {
    expect(statusBadge(SubscriptionStatus.PastDue)).toMatchObject({ tone: 'amber' });
  });
});

describe('discountLabel', () => {
  it.each([
    [
      'a percentage for one invoice',
      { duration: 'once', percentOff: 20 },
      '20% off your next invoice',
    ],
    [
      'a fixed amount for good',
      { duration: 'forever', amountOffCents: 1000 },
      '$10.00 off every invoice',
    ],
    [
      'a checked code lasting months',
      { duration: 'repeating', durationInMonths: 3, percentOff: 15 },
      '15% off for 3 months',
    ],
    [
      'a checked code lasting one month',
      { duration: 'repeating', durationInMonths: 1, percentOff: 15 },
      '15% off for 1 month',
    ],
  ] as const)('describes %s', (_case, discount, expected) => {
    expect(discountLabel(discount)).toBe(expected);
  });

  // Noon local time, so no time zone moves either date into another year.
  const NOW = new Date(2026, 5, 1, 12);
  const runningUntil = (endsAt: Date) =>
    discountLabel(
      { duration: 'repeating', durationInMonths: 3, endsAt: endsAt.toISOString(), percentOff: 15 },
      NOW,
    );

  it('gives the end date of a running discount rather than its length, without a year this year', () => {
    const endsAt = new Date(2026, 10, 11, 12);
    expect(runningUntil(endsAt)).toBe(`15% off until ${formatMonthDay(endsAt.toISOString())}`);
  });

  it('states the year of an end date in a later year', () => {
    const endsAt = new Date(2027, 0, 5, 12);
    expect(runningUntil(endsAt)).toBe(`15% off until ${formatDate(endsAt.toISOString())}`);
  });
});

describe('getAppliedDiscounts', () => {
  const DISCOUNT = { duration: 'forever', percentOff: 20 } as const;
  const withDiscount = (status: SubscriptionStatus) =>
    subscription({ status, pricePerTbCents: 499, discounts: [DISCOUNT] });

  it.each([SubscriptionStatus.Active, SubscriptionStatus.PastDue])(
    'keeps the discount on a %s subscription, which is still invoiced',
    (status) => {
      expect(getAppliedDiscounts(withDiscount(status))).toStrictEqual([DISCOUNT]);
    },
  );

  it.each([
    SubscriptionStatus.Canceled,
    SubscriptionStatus.GracePeriod,
    SubscriptionStatus.Trialing,
    SubscriptionStatus.Manual,
    SubscriptionStatus.Inactive,
  ])('drops the discount on a %s subscription, which no invoice will take it off', (status) => {
    expect(getAppliedDiscounts(withDiscount(status))).toStrictEqual([]);
  });

  it('estimates a grace period at the full rate, since its subscription is canceled', () => {
    const grace = withDiscount(SubscriptionStatus.GracePeriod);
    expect(costDisclosure(grace, TB_BYTES)).toMatchObject({
      kind: 'estimate',
      cents: 499,
      discounted: false,
    });
  });
});

describe('getDiscountedRateCents', () => {
  const running = (discounts: Subscription['discounts']) =>
    subscription({ status: SubscriptionStatus.Active, pricePerTbCents: 499, discounts });

  it.each([
    [
      'a percentage for some months',
      { duration: 'repeating', durationInMonths: 3, percentOff: 20 },
    ],
    ['a percentage for good', { duration: 'forever', percentOff: 20 }],
  ] as const)('takes %s off the rate', (_case, discount) => {
    expect(getDiscountedRateCents(running([discount]))).toBe(399);
  });

  it.each([
    // Comes off the next invoice only, so it is not a monthly rate.
    ['a percentage for one invoice', { duration: 'once', percentOff: 20 }],
    // Comes off the invoice, not each TB.
    ['a fixed amount', { duration: 'forever', amountOffCents: 100 }],
  ] as const)('leaves the rate as listed for %s', (_case, discount) => {
    expect(getDiscountedRateCents(running([discount]))).toBeNull();
  });

  it('takes only the percentage off when a fixed amount applies alongside it', () => {
    expect(
      getDiscountedRateCents(
        running([
          { duration: 'forever', percentOff: 20 },
          { duration: 'forever', amountOffCents: 100 },
        ]),
      ),
    ).toBe(399);
  });

  it('gives no discounted rate without a discount', () => {
    expect(getDiscountedRateCents(running([]))).toBeNull();
  });

  it('gives no discounted rate during a trial, which charges nothing yet', () => {
    const trial = subscription({
      status: SubscriptionStatus.Trialing,
      pricePerTbCents: 499,
      discounts: [{ duration: 'forever', percentOff: 20 }],
    });
    expect(getDiscountedRateCents(trial)).toBeNull();
  });
});

describe('estimateDiscountNote', () => {
  it.each([
    ['a percentage', [{ duration: 'forever', percentOff: 20 }], 'Including 20% discount'],
    ['a fixed amount', [{ duration: 'once', amountOffCents: 1000 }], 'Including $10.00 discount'],
    [
      'several discounts, without adding them up',
      [
        { duration: 'forever', percentOff: 20 },
        { duration: 'once', amountOffCents: 1000 },
      ],
      'Including discounts',
    ],
  ] as const)('names %s', (_case, discounts, expected) => {
    expect(estimateDiscountNote([...discounts])).toBe(expected);
  });

  it('says nothing when there is no discount', () => {
    expect(estimateDiscountNote([])).toBeNull();
  });
});

// What get-billing reports for an org on a sales agreement invoiced by hand.
describe('an org billed manually', () => {
  const MANUAL = subscription({ planId: PlanId.Manual, status: SubscriptionStatus.Manual });

  it('is called a custom plan', () => {
    expect(planTitle(MANUAL)).toBe('Custom plan');
  });

  it('says it is billed manually instead of stating a price', () => {
    expect(pricingLine(MANUAL)).toBe('Billed manually');
  });

  it('states no renewal, since there is no billing period to renew', () => {
    expect(timelineLine(MANUAL)).toBeNull();
  });

  it('points at the agreement instead of estimating a bill', () => {
    expect(costDisclosure(MANUAL, TB_BYTES)).toStrictEqual({ kind: 'agreement' });
  });

  it('is invoiced rather than missing a card', () => {
    expect(paymentPosture({ subscription: MANUAL })).toBe('invoiced');
  });

  it('does not offer a card change', () => {
    expect(allowsPaymentMethodChange(MANUAL)).toBe(false);
  });

  it('offers a card change when the account is a contract', () => {
    expect(allowsPaymentMethodChange({ ...MANUAL, billingMode: 'contract' })).toBe(true);
  });
});

describe('allowsPaymentMethodChange', () => {
  it('allows a self-serve account to change its card', () => {
    expect(allowsPaymentMethodChange(subscription({ status: SubscriptionStatus.Active }))).toBe(
      true,
    );
  });
});

describe('paymentMethodSavedMessage', () => {
  it('says the card was saved for a contract, and does not say a subscription started', () => {
    expect(paymentMethodSavedMessage({ billingMode: 'contract' }, 'SAVE10')).toBe('Card saved.');
  });

  it('names the promo code when a self-serve subscription starts with one', () => {
    expect(paymentMethodSavedMessage(subscription(), 'SAVE10')).toBe(
      'Subscription activated with promo code SAVE10',
    );
  });

  it('says the subscription was activated when there is no promo code', () => {
    expect(paymentMethodSavedMessage(subscription())).toBe('Subscription activated!');
  });
});

describe('getCardBrandName', () => {
  it.each([
    ['amex', 'American Express'],
    ['jcb', 'JCB'],
    ['unionpay', 'UnionPay'],
    ['eftpos_au', 'eftpos'],
  ])('names a %s card %s, not by its capitalised ID', (brand, name) => {
    expect(getCardBrandName(brand)).toBe(name);
  });

  it('matches the brand whatever its case', () => {
    expect(getCardBrandName('VISA')).toBe('Visa');
  });

  it.each([
    // Stripe's own word for a card it could not identify.
    ['unknown'],
    // A brand Stripe might add before this list does.
    ['any-new-brand'],
    // An empty brand from a payment method saved without one.
    [''],
  ])('calls the card "Card" for the brand %j, which has no name', (brand) => {
    expect(getCardBrandName(brand)).toBe('Card');
  });

  it('calls the card "Card" for a brand that names an object property', () => {
    // `constructor` is on every object's prototype, and stays the same once
    // lowercased; the lookup must not find it there.
    expect(getCardBrandName('constructor')).toBe('Card');
  });
});
