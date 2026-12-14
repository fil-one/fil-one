import { describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { BillingMode, SubscriptionStatus } from '@filone/shared';

import {
  classifyContractInvoice,
  collectSubscriptionPages,
  ContractMeterSkipReason,
  decideContractMeter,
  billingRowCouldBeContract,
  isContractBillingRow,
  isTaggedContractSibling,
  subscriptionUpdateMustReadContractCustomer,
  subscriptionUpdateWouldReduceAccess,
  isSelfServeCardFailure,
  isStripeContractBillingMode,
  readContractPeriodStart,
} from './contract-billing.ts';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const OPEN_PERIOD_START = Math.floor(Date.parse('2026-05-01T00:00:00.000Z') / 1000);
const OPEN_PERIOD_END = Math.floor(Date.parse('2026-07-01T00:00:00.000Z') / 1000);

const METERED_PRICE = {
  id: 'price_gb',
  recurring: { usage_type: 'metered', meter: 'mtr_gb' },
};

function subscriptionWithPeriod(start?: number, end?: number): Stripe.Subscription {
  if (start === undefined && end === undefined) {
    return { items: { data: [] } } as unknown as Stripe.Subscription;
  }
  return {
    items: {
      data: [
        {
          price: METERED_PRICE,
          ...(start !== undefined ? { current_period_start: start } : {}),
          ...(end !== undefined ? { current_period_end: end } : {}),
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

function isResourceMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'resource_missing'
  );
}

describe('isContractBillingRow', () => {
  it('is a contract when a manual row is marked contract', () => {
    expect(
      isContractBillingRow({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: BillingMode.Contract,
      }),
    ).toBe(true);
  });

  it('is not a contract for a manual row with no mark', () => {
    expect(isContractBillingRow({ subscriptionStatus: SubscriptionStatus.Manual })).toBe(false);
  });

  it('is not a contract for a self-serve row', () => {
    expect(
      isContractBillingRow({
        subscriptionStatus: SubscriptionStatus.Active,
        billingMode: BillingMode.Contract,
      }),
    ).toBe(false);
  });
});

describe('billingRowCouldBeContract', () => {
  it('is a possible contract when the row is manual', () => {
    expect(billingRowCouldBeContract({ subscriptionStatus: SubscriptionStatus.Manual })).toBe(true);
  });

  it('is not a possible contract for a self-serve row', () => {
    expect(billingRowCouldBeContract({ subscriptionStatus: SubscriptionStatus.Active })).toBe(
      false,
    );
  });

  it('is not a possible contract when the org has no billing row', () => {
    expect(billingRowCouldBeContract(undefined)).toBe(false);
  });
});

describe('subscriptionUpdateWouldReduceAccess', () => {
  it.each(['active', 'trialing'])(
    'does not reduce access for a %s subscription with no cancel date',
    (status) => {
      expect(subscriptionUpdateWouldReduceAccess({ status })).toBe(false);
    },
  );

  it.each(['past_due', 'unpaid', 'paused', 'incomplete_expired'])(
    'reduces access when the status is %s',
    (status) => {
      expect(subscriptionUpdateWouldReduceAccess({ status })).toBe(true);
    },
  );

  it('reduces access when an active subscription is set to cancel', () => {
    expect(
      subscriptionUpdateWouldReduceAccess({ status: 'active', cancel_at_period_end: true }),
    ).toBe(true);
  });
});

describe('subscriptionUpdateMustReadContractCustomer', () => {
  it('reads the customer for a trialing update', () => {
    expect(subscriptionUpdateMustReadContractCustomer({ status: 'trialing' })).toBe(true);
  });

  it('does not read the customer for an active update with no cancel date', () => {
    expect(subscriptionUpdateMustReadContractCustomer({ status: 'active' })).toBe(false);
  });
});

describe('isStripeContractBillingMode', () => {
  it('reads billing_mode=contract off Stripe metadata', () => {
    expect(isStripeContractBillingMode({ billing_mode: 'contract' })).toBe(true);
  });

  it('does not treat any other metadata value as a contract', () => {
    expect(isStripeContractBillingMode({ billing_mode: 'flexible' })).toBe(false);
    expect(isStripeContractBillingMode(undefined)).toBe(false);
  });
});

describe('readContractPeriodStart', () => {
  it('returns the subscription item period as an ISO time when now is inside it', () => {
    expect(
      readContractPeriodStart(subscriptionWithPeriod(OPEN_PERIOD_START, OPEN_PERIOD_END), NOW),
    ).toStrictEqual({
      periodStart: '2026-05-01T00:00:00.000Z',
    });
  });

  it.each([
    ['missing', undefined, OPEN_PERIOD_END],
    ['not positive', 0, OPEN_PERIOD_END],
    ['still in the future', Math.floor(NOW / 1000) + 86_400, Math.floor(NOW / 1000) + 172_800],
    ['already ended', OPEN_PERIOD_START, Math.floor(NOW / 1000) - 1],
    ['ending at this instant', OPEN_PERIOD_START, Math.floor(NOW / 1000)],
    ['missing its end', OPEN_PERIOD_START, undefined],
  ] as const)('has no open period when the period is %s', (_case, start, end) => {
    expect(readContractPeriodStart(subscriptionWithPeriod(start, end), NOW)).toStrictEqual({
      notStarted: true,
    });
  });

  it('reads the period from the metered price when a licensed item is listed first', () => {
    const subscription = {
      items: {
        data: [
          {
            price: { id: 'price_seat', recurring: { usage_type: 'licensed', meter: null } },
            current_period_start: 1,
            current_period_end: 2,
          },
          {
            price: METERED_PRICE,
            current_period_start: OPEN_PERIOD_START,
            current_period_end: OPEN_PERIOD_END,
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    expect(readContractPeriodStart(subscription, NOW)).toStrictEqual({
      periodStart: '2026-05-01T00:00:00.000Z',
    });
  });

  it('has no open period when more than one item is metered', () => {
    const subscription = {
      items: {
        data: [
          {
            price: { id: 'price_other', recurring: { usage_type: 'metered', meter: 'mtr_other' } },
            current_period_start: 1,
            current_period_end: 2,
          },
          {
            price: METERED_PRICE,
            current_period_start: OPEN_PERIOD_START,
            current_period_end: OPEN_PERIOD_END,
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    expect(readContractPeriodStart(subscription, NOW)).toStrictEqual({ notStarted: true });
  });

  it('has no open period when no item is a metered price', () => {
    const subscription = {
      items: {
        data: [
          {
            price: { recurring: { usage_type: 'licensed', meter: null } },
            current_period_start: OPEN_PERIOD_START,
            current_period_end: OPEN_PERIOD_END,
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    expect(readContractPeriodStart(subscription, NOW)).toStrictEqual({ notStarted: true });
  });
});

describe('decideContractMeter', () => {
  const openItem = {
    price: METERED_PRICE,
    current_period_start: OPEN_PERIOD_START,
    current_period_end: OPEN_PERIOD_END,
  };

  function meter(subscriptionId: string | undefined, subscription?: Stripe.Subscription) {
    const retrieveSubscription = vi.fn(async () => subscription ?? ({} as Stripe.Subscription));
    const retrieveCustomer = vi.fn(
      async () => ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
    );
    return {
      retrieveSubscription,
      retrieveCustomer,
      decision: decideContractMeter({
        subscriptionId,
        nowMs: NOW,
        retrieveSubscription,
        retrieveCustomer,
        isResourceMissing,
      }),
    };
  }

  it('meters a tagged subscription whose period contains now', async () => {
    const { decision, retrieveCustomer } = meter('sub_contract', {
      id: 'sub_contract',
      status: 'active',
      metadata: { billing_mode: 'contract' },
      items: { data: [openItem] },
    } as unknown as Stripe.Subscription);

    await expect(decision).resolves.toStrictEqual({
      ok: true,
      periodStart: '2026-05-01T00:00:00.000Z',
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
  });

  it.each(['active', 'past_due', 'unpaid'] as const)(
    'meters a %s subscription when the contract tag is on the customer',
    async (status) => {
      const retrieveSubscription = vi.fn(
        async () =>
          ({
            id: 'sub_contract',
            status,
            customer: 'cus_any',
            metadata: {},
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
      );
      const retrieveCustomer = vi.fn(
        async () =>
          ({ id: 'cus_any', metadata: { billing_mode: 'contract' } }) as unknown as Stripe.Customer,
      );

      await expect(
        decideContractMeter({
          subscriptionId: 'sub_contract',
          nowMs: NOW,
          retrieveSubscription,
          retrieveCustomer,
          isResourceMissing,
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(retrieveCustomer).toHaveBeenCalledWith('cus_any');
    },
  );

  it('does not meter an untagged subscription when a tagged contract subscription exists', async () => {
    const listCustomerSubscriptions = vi.fn(
      async () =>
        [
          {
            id: 'sub_contract',
            status: 'past_due',
            metadata: { billing_mode: 'contract' },
          },
        ] as unknown as Stripe.Subscription[],
    );

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_leftover',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_leftover',
            status: 'active',
            customer: 'cus_any',
            metadata: {},
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: { billing_mode: 'contract' } }) as unknown as Stripe.Customer,
        listCustomerSubscriptions,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.TaggedSibling,
    });
  });

  it('meters the untagged subscription the billing row points to when no tagged sibling exists', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'unpaid',
            customer: 'cus_any',
            metadata: {},
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: { billing_mode: 'contract' } }) as unknown as Stripe.Customer,
        listCustomerSubscriptions: async () =>
          [
            {
              id: 'sub_contract',
              status: 'unpaid',
              metadata: {},
            },
            {
              id: 'sub_canceled',
              status: 'canceled',
              metadata: { billing_mode: 'contract' },
            },
          ] as unknown as Stripe.Subscription[],
        isResourceMissing,
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('meters a tagged subscription even when another tagged subscription exists', async () => {
    const listCustomerSubscriptions = vi.fn(async () => [] as Stripe.Subscription[]);

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            customer: 'cus_any',
            metadata: { billing_mode: 'contract' },
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        listCustomerSubscriptions,
        isResourceMissing,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(listCustomerSubscriptions).not.toHaveBeenCalled();
  });

  it('does not meter the first metered item when no price is configured', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: {
                    id: 'price_other',
                    recurring: { usage_type: 'metered', meter: 'mtr_other' },
                  },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
                {
                  price: METERED_PRICE,
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.AmbiguousMeteredPrice,
    });
  });

  it('does not meter an untagged subscription beside a paused tagged contract', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_leftover',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_leftover',
            status: 'active',
            customer: 'cus_any',
            metadata: {},
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: { billing_mode: 'contract' } }) as unknown as Stripe.Customer,
        listCustomerSubscriptions: async () =>
          [
            {
              id: 'sub_contract',
              status: 'paused',
              metadata: { billing_mode: 'contract' },
            },
          ] as unknown as Stripe.Subscription[],
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.TaggedSibling,
    });
  });

  it('meters the only metered item when its price is not the configured Stripe price', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: {
                    id: 'price_other',
                    recurring: { usage_type: 'metered', meter: 'mtr_other' },
                  },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: true,
      periodStart: '2026-05-01T00:00:00.000Z',
    });
  });

  it('meters the item when its meter event name is the one the run would send', async () => {
    const retrieveMeter = vi.fn(async () => ({ event_name: 'storage_usage' }));

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        meterEventName: 'storage_usage',
        nowMs: NOW,
        retrieveMeter,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: {
                    id: 'price_other',
                    recurring: { usage_type: 'metered', meter: 'mtr_other' },
                  },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: true,
      periodStart: '2026-05-01T00:00:00.000Z',
    });
    expect(retrieveMeter).toHaveBeenCalledWith('mtr_other');
  });

  it('does not meter a contract item whose meter event name differs from the one the run sends', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        meterEventName: 'storage_usage',
        nowMs: NOW,
        retrieveMeter: async () => ({ event_name: 'contract_storage' }),
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: {
                    id: 'price_contract',
                    recurring: { usage_type: 'metered', meter: 'mtr_contract' },
                  },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.MeterMismatch,
    });
  });

  it.each([
    ['the metered item has no meter', null],
    ['Stripe has deleted the meter', 'mtr_gone'],
  ] as const)('skips with meter_missing when %s', async (_case, meterId) => {
    const missing = Object.assign(new Error('missing'), { code: 'resource_missing' });

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        meterEventName: 'storage_usage',
        nowMs: NOW,
        retrieveMeter: async () => {
          throw missing;
        },
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: {
                    id: 'price_contract',
                    recurring: { usage_type: 'metered', meter: meterId },
                  },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.MeterMissing,
    });
  });

  it('retries when the meter lookup fails for a reason other than a missing meter', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        meterEventName: 'storage_usage',
        nowMs: NOW,
        retrieveMeter: async () => {
          throw new Error('stripe down');
        },
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).rejects.toThrow('stripe down');
  });

  it('does not meter a contract subscription that has no metered item', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            metadata: { billing_mode: 'contract' },
            items: {
              data: [
                {
                  price: { id: 'price_seat', recurring: { usage_type: 'licensed', meter: null } },
                  current_period_start: OPEN_PERIOD_START,
                  current_period_end: OPEN_PERIOD_END,
                },
              ],
            },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.MeteredPriceMissing,
    });
  });

  it('does not meter a trialing subscription just because the customer is tagged', async () => {
    const retrieveCustomer = vi.fn(
      async () =>
        ({ id: 'cus_any', metadata: { billing_mode: 'contract' } }) as unknown as Stripe.Customer,
    );

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_trial',
        stripeCustomerId: 'cus_any',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_trial',
            status: 'trialing',
            customer: 'cus_any',
            metadata: {},
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.Untagged,
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
  });

  it.each(['paused', 'incomplete'] as const)(
    'does not meter a %s subscription even when it is tagged',
    async (status) => {
      await expect(
        decideContractMeter({
          subscriptionId: 'sub_contract',
          nowMs: NOW,
          retrieveSubscription: async () =>
            ({
              id: 'sub_contract',
              status,
              customer: 'cus_any',
              metadata: { billing_mode: 'contract' },
              items: { data: [openItem] },
            }) as unknown as Stripe.Subscription,
          retrieveCustomer: async () =>
            ({ id: 'cus_any', metadata: {} }) as unknown as Stripe.Customer,
          isResourceMissing,
        }),
      ).resolves.toStrictEqual({
        ok: false,
        reason: ContractMeterSkipReason.NotMeterable,
      });
    },
  );

  it('does not meter a subscription that belongs to a different customer', async () => {
    await expect(
      decideContractMeter({
        subscriptionId: 'sub_contract',
        stripeCustomerId: 'cus_row',
        nowMs: NOW,
        retrieveSubscription: async () =>
          ({
            id: 'sub_contract',
            status: 'active',
            customer: 'cus_other',
            metadata: { billing_mode: 'contract' },
            items: { data: [openItem] },
          }) as unknown as Stripe.Subscription,
        retrieveCustomer: async () =>
          ({ id: 'cus_other', metadata: {} }) as unknown as Stripe.Customer,
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.WrongCustomer,
    });
  });

  it('skips a row that names no subscription', async () => {
    const { decision, retrieveSubscription } = meter(undefined);

    await expect(decision).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.MissingSubscription,
    });
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it.each(['canceled', 'incomplete_expired'] as const)(
    'skips a %s subscription',
    async (status) => {
      const { decision } = meter('sub_old', {
        id: 'sub_old',
        status,
        metadata: { billing_mode: 'contract' },
        items: { data: [openItem] },
      } as unknown as Stripe.Subscription);

      await expect(decision).resolves.toStrictEqual({
        ok: false,
        reason: ContractMeterSkipReason.SubscriptionEnded,
      });
    },
  );

  it('skips a subscription Stripe has ended', async () => {
    const { decision } = meter('sub_old', {
      id: 'sub_old',
      status: 'active',
      ended_at: OPEN_PERIOD_START,
      metadata: { billing_mode: 'contract' },
      items: { data: [openItem] },
    } as unknown as Stripe.Subscription);

    await expect(decision).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.SubscriptionEnded,
    });
  });

  it('skips an untagged trial subscription', async () => {
    const { decision } = meter('sub_trial', {
      id: 'sub_trial',
      status: 'trialing',
      customer: 'cus_any',
      metadata: {},
      items: { data: [openItem] },
    } as unknown as Stripe.Subscription);

    await expect(decision).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.Untagged,
    });
  });

  it('skips when Stripe has no such subscription', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'resource_missing' });
    const retrieveSubscription = vi.fn(async () => {
      throw missing;
    });

    await expect(
      decideContractMeter({
        subscriptionId: 'sub_gone',
        nowMs: NOW,
        retrieveSubscription,
        retrieveCustomer: vi.fn(),
        isResourceMissing,
      }),
    ).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.SubscriptionMissing,
    });
  });

  it('skips when the period does not contain now', async () => {
    const { decision } = meter('sub_contract', {
      id: 'sub_contract',
      status: 'active',
      metadata: { billing_mode: 'contract' },
      items: {
        data: [
          {
            price: METERED_PRICE,
            current_period_start: OPEN_PERIOD_START,
            current_period_end: OPEN_PERIOD_START + 1,
          },
        ],
      },
    } as unknown as Stripe.Subscription);

    await expect(decision).resolves.toStrictEqual({
      ok: false,
      reason: ContractMeterSkipReason.NoOpenPeriod,
    });
  });
});

describe('collectSubscriptionPages', () => {
  it('follows has_more and stops on an empty page', async () => {
    const listPage = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 'sub_page_1' }],
        has_more: true,
      })
      .mockResolvedValueOnce({ data: [], has_more: true });

    await expect(collectSubscriptionPages(listPage)).resolves.toStrictEqual([{ id: 'sub_page_1' }]);
    expect(listPage).toHaveBeenNthCalledWith(1, undefined);
    expect(listPage).toHaveBeenNthCalledWith(2, 'sub_page_1');
  });
});

describe('isTaggedContractSibling', () => {
  it.each(['paused', 'incomplete'] as const)(
    'keeps a %s subscription that carries the contract tag',
    (status) => {
      expect(
        isTaggedContractSibling(
          {
            id: 'sub_contract',
            status,
            metadata: { billing_mode: 'contract' },
          } as unknown as Stripe.Subscription,
          'sub_leftover',
        ),
      ).toBe(true);
    },
  );
});

describe('isSelfServeCardFailure', () => {
  it('counts a charge that is not tagged as a contract', () => {
    expect(isSelfServeCardFailure({ id: 'in_any', customer: 'cus_any' } as Stripe.Invoice)).toBe(
      true,
    );
  });

  it('leaves a send_invoice invoice out', () => {
    expect(
      isSelfServeCardFailure({
        id: 'in_any',
        collection_method: 'send_invoice',
      } as Stripe.Invoice),
    ).toBe(false);
  });

  it('leaves an invoice tagged billing_mode=contract out', () => {
    expect(
      isSelfServeCardFailure({
        id: 'in_any',
        parent: { subscription_details: { metadata: { billing_mode: 'contract' } } },
      } as unknown as Stripe.Invoice),
    ).toBe(false);
  });
});

describe('classifyContractInvoice', () => {
  const retrieveCustomer = vi.fn();
  const retrieveSubscription = vi.fn();
  const readBillingRow = vi.fn();

  it('reads the contract mark on the invoice subscription snapshot and does not retrieve', async () => {
    retrieveCustomer.mockClear();
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      metadata: { orgId: 'any-org' },
      parent: {
        subscription_details: {
          metadata: { billing_mode: 'contract', orgId: 'any-org' },
          subscription: 'sub_any',
        },
      },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({
      contract: true,
      orgId: 'any-org',
      customerId: 'cus_any',
      subscriptionId: 'sub_any',
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('reads the contract mark from the retrieved customer', async () => {
    retrieveCustomer.mockResolvedValue({
      id: 'cus_any',
      metadata: { billing_mode: 'contract', orgId: 'any-org' },
    });
    const invoice = { id: 'in_any', customer: 'cus_any' } as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: true, orgId: 'any-org', customerId: 'cus_any' });
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('reads the contract mark from the billing row when Stripe metadata has none', async () => {
    retrieveCustomer.mockResolvedValue({ id: 'cus_any', metadata: { orgId: 'any-org' } });
    retrieveSubscription.mockResolvedValue({ id: 'sub_any', metadata: { orgId: 'any-org' } });
    readBillingRow.mockResolvedValue({
      subscriptionStatus: SubscriptionStatus.Manual,
      billingMode: BillingMode.Contract,
    });
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      parent: { subscription_details: { subscription: 'sub_any' } },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: true, orgId: 'any-org', subscriptionId: 'sub_any' });
    expect(readBillingRow).toHaveBeenCalledWith('any-org');
  });

  it('ignores a contract tag on a subscription that belongs to another customer', async () => {
    retrieveCustomer.mockResolvedValue({ id: 'cus_any', metadata: { orgId: 'any-org' } });
    retrieveSubscription.mockResolvedValue({
      id: 'sub_other',
      customer: 'cus_other',
      metadata: { billing_mode: 'contract' },
    });
    readBillingRow.mockResolvedValue({ subscriptionStatus: SubscriptionStatus.Active });
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      parent: { subscription_details: { subscription: 'sub_other' } },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: false, orgId: 'any-org' });
  });

  it('reads the contract row by customer id when the invoice names no org', async () => {
    readBillingRow.mockClear();
    retrieveCustomer.mockResolvedValue({ id: 'cus_any', metadata: {} });
    const findBillingRowByCustomer = vi.fn(async () => ({
      orgId: 'any-org',
      subscriptionStatus: SubscriptionStatus.Manual,
      billingMode: BillingMode.Contract,
    }));
    const invoice = { id: 'in_any', customer: 'cus_any' } as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, {
        retrieveCustomer,
        retrieveSubscription,
        readBillingRow,
        findBillingRowByCustomer,
      }),
    ).resolves.toMatchObject({ contract: true, orgId: 'any-org', customerId: 'cus_any' });
    expect(readBillingRow).not.toHaveBeenCalled();
  });

  it('is not a contract when the subscription is missing and the row is self-serve', async () => {
    retrieveCustomer.mockResolvedValue({ id: 'cus_any', metadata: { orgId: 'any-org' } });
    retrieveSubscription.mockRejectedValue(Object.assign(new Error('missing'), { code: 'gone' }));
    readBillingRow.mockResolvedValue({ subscriptionStatus: SubscriptionStatus.PastDue });
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      parent: { subscription_details: { subscription: 'sub_gone' } },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, {
        retrieveCustomer,
        retrieveSubscription,
        readBillingRow,
        isResourceMissing: (error) => (error as { code?: string }).code === 'gone',
      }),
    ).resolves.toMatchObject({ contract: false, orgId: 'any-org' });
    expect(readBillingRow).toHaveBeenCalledWith('any-org');
  });

  it('is not a contract for a self-serve invoice', async () => {
    retrieveCustomer.mockResolvedValue({
      id: 'cus_any',
      metadata: { orgId: 'any-org' },
    });
    readBillingRow.mockResolvedValue({ subscriptionStatus: SubscriptionStatus.Active });
    const invoice = { id: 'in_any', customer: 'cus_any' } as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: false, orgId: 'any-org' });
  });
});
