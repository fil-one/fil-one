import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import {
  PlanId,
  SubscriptionStatus,
  TRIAL_EGRESS_LIMIT,
  TRIAL_STORAGE_LIMIT,
} from '@filone/shared';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    StripeSecretKey: { value: 'sk_test_fake' },
    StripePriceId: { value: 'price_test_fake' },
  },
}));

const mockSubscriptionsRetrieve = vi.fn();

vi.mock('../lib/stripe-client.ts', () => ({
  getStripeClient: () => ({
    subscriptions: { retrieve: mockSubscriptionsRetrieve },
  }),
  getBillingSecrets: () => ({
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_PRICE_ID: 'price_test_fake',
  }),
}));

const ddbMock = mockClient(DynamoDBClient);

// The trial claim itself is the subscription guard's, tested there. What this
// endpoint owes is firing it on exactly the records that leave it open — no
// guard sits in front of the route the dashboard calls first.
const mockClaimTrialIfEligible = vi.fn();
vi.mock('../lib/trial-claim.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/trial-claim.ts')>()),
  claimTrialIfEligible: (...args: unknown[]) => mockClaimTrialIfEligible(...args),
}));

import { baseHandler } from './get-billing.ts';
import { buildEvent } from '../test/lambda-test-utilities.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const USER_INFO = { userId: 'user-1', orgId: 'org-1' };

/** Effective caps a row with no override reports. */
const DEFAULT_TRIAL_CAPS = {
  trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
  trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
};

/** The subscription row's key, and the dead `CUSTOMER#` key the cleanup step deletes. */
const ORG_KEY = { pk: { S: `ORG#${USER_INFO.orgId}` }, sk: { S: 'SUBSCRIPTION' } };
const LEGACY_KEY = { pk: { S: `CUSTOMER#${USER_INFO.userId}` }, sk: { S: 'SUBSCRIPTION' } };

/** The org's row — the only row a read can land on. */
function subscriptionItem(overrides: Record<string, unknown> = {}) {
  return {
    Item: marshall({
      pk: ORG_KEY.pk.S,
      sk: 'SUBSCRIPTION',
      orgId: USER_INFO.orgId,
      ...overrides,
    }),
  };
}

/** A row on the dead key, planted so a test can prove no read reaches it. */
function legacySubscriptionItem(overrides: Record<string, unknown> = {}) {
  return {
    Item: marshall({
      pk: LEGACY_KEY.pk.S,
      sk: 'SUBSCRIPTION',
      ...overrides,
    }),
  };
}

/** The partition keys the updates landed on, in the order the store wrote them. */
function updatedKeys() {
  return ddbMock.commandCalls(UpdateItemCommand).map((call) => call.args[0].input.Key?.pk?.S);
}

const METER_ID = 'mtr_61UONtrahRgx1CRqB41AQEKri8lBk7M8';
const PRODUCT_ID = 'prod_UDQoxmv2XKmKsP';

/**
 * Current plan as Stripe returns it: $4.99/TB metered in GB, priced as a
 * graduated tiered price. The first tier's flat fee is the $4.99 monthly
 * minimum and covers the first 1000 GB; above it, usage bills at the same rate,
 * which is sub-cent and therefore exact only in `unit_amount_decimal`.
 */
const TIERED_PRICE = {
  id: 'price_1Tw0qsAQEKri8lBkpE0gCk5G',
  object: 'price',
  active: true,
  billing_scheme: 'tiered',
  created: 1784729426,
  currency: 'usd',
  custom_unit_amount: null,
  livemode: true,
  lookup_key: null,
  metadata: {},
  nickname: '$0.00499 per GB ($4.99 per TB) / mo, with 1TB minimum commitment',
  product: PRODUCT_ID,
  recurring: {
    interval: 'month',
    interval_count: 1,
    meter: METER_ID,
    trial_period_days: null,
    usage_type: 'metered',
  },
  tax_behavior: 'unspecified',
  tiers: [
    {
      up_to: 1000,
      flat_amount: 499,
      flat_amount_decimal: '499',
      unit_amount: 0,
      unit_amount_decimal: '0',
    },
    {
      up_to: null,
      flat_amount: null,
      flat_amount_decimal: null,
      unit_amount: null,
      unit_amount_decimal: '0.499',
    },
  ],
  tiers_mode: 'graduated',
  transform_quantity: null,
  type: 'recurring',
  unit_amount: null,
  unit_amount_decimal: null,
};

/**
 * Grandfathered pre-minimum plan as Stripe returns it: the same $4.99/TB
 * metered in GB, but a plain per-unit price — no tiers, so no minimum. The
 * sub-cent rate leaves `unit_amount` null and lives in `unit_amount_decimal`.
 */
const GRANDFATHERED_PRICE = {
  id: 'price_1TEzwVAQEKri8lBkcbnifwsE',
  object: 'price',
  active: true,
  billing_scheme: 'per_unit',
  created: 1774477827,
  currency: 'usd',
  custom_unit_amount: null,
  livemode: true,
  lookup_key: null,
  metadata: {},
  nickname: '$0.00499 per GB ($4.99 per TB) / mo',
  product: PRODUCT_ID,
  recurring: {
    interval: 'month',
    interval_count: 1,
    meter: METER_ID,
    trial_period_days: null,
    usage_type: 'metered',
  },
  tax_behavior: 'unspecified',
  tiers_mode: null,
  transform_quantity: null,
  type: 'recurring',
  unit_amount: null,
  unit_amount_decimal: '0.499',
};

/** The trimmed snapshots persisted on the billing record — immutable fields only. */
const CACHED_TIERED_PRICE = {
  id: TIERED_PRICE.id,
  product: PRODUCT_ID,
  currency: 'usd',
  billing_scheme: 'tiered',
  tiers_mode: 'graduated',
  unit_amount: null,
  unit_amount_decimal: null,
  tiers: TIERED_PRICE.tiers,
  recurring: { interval: 'month', interval_count: 1, usage_type: 'metered', meter: METER_ID },
};

const CACHED_GRANDFATHERED_PRICE = {
  id: GRANDFATHERED_PRICE.id,
  product: PRODUCT_ID,
  currency: 'usd',
  billing_scheme: 'per_unit',
  tiers_mode: null,
  unit_amount: null,
  unit_amount_decimal: '0.499',
  recurring: { interval: 'month', interval_count: 1, usage_type: 'metered', meter: METER_ID },
};

function stripeSubscription(price?: Record<string, unknown>, overrides: object = {}) {
  return {
    default_payment_method: null,
    discounts: [],
    ...(price ? { items: { data: [{ price }] } } : {}),
    ...overrides,
  };
}

/** Stripe's 404 for a subscription deleted upstream, as the SDK surfaces it. */
function stripeResourceMissing() {
  const err = new Error("No such subscription: 'sub_456'") as Error & { code: string };
  err.code = 'resource_missing';
  return err;
}

function activeRecordWith(overrides: Record<string, unknown> = {}) {
  return subscriptionItem({
    stripeCustomerId: 'cus_123',
    subscriptionId: 'sub_456',
    subscriptionStatus: SubscriptionStatus.Active,
    ...overrides,
  });
}

function storedStripePrice() {
  const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
  const values = updateCalls.at(0)?.args.at(0)?.input.ExpressionAttributeValues;
  return values?.[':price'] ? unmarshall(values[':price'].M as never) : undefined;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('get-billing baseHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ddbMock.reset();
    delete process.env.CONTRACT_CARD_SETUP_ENABLED;
    mockClaimTrialIfEligible.mockResolvedValue('not-own-org');
  });

  // The distinction the endpoint rests on: absent status ⇒ inactive; present
  // status with no Stripe customer ⇒ report that stored status.

  it('reports an inactive subscription when no billing record exists', async () => {
    ddbMock.on(GetItemCommand).resolves({});

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.None,
        status: SubscriptionStatus.Inactive,
      },
    });
  });

  // A record can exist without a subscriptionStatus (e.g. the customer mapping
  // create-setup-intent writes). No status means no entitlement — the guard
  // 403s these accounts, and this endpoint must not report a trial for them.
  const statuslessRecordVariants: Record<string, Record<string, unknown>> = {
    'bare record': {},
    'customer mapping only': { stripeCustomerId: 'cus_123' },
    'customer mapping with cached price': {
      stripeCustomerId: 'cus_123',
      stripePrice: CACHED_GRANDFATHERED_PRICE,
    },
  };
  for (const [description, overrides] of Object.entries(statuslessRecordVariants)) {
    it(`reports inactive for a record with no subscription status (${description})`, async () => {
      ddbMock.on(GetItemCommand).resolves(subscriptionItem(overrides));

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(String(result.body));
      expect(body).toStrictEqual({
        subscription: {
          ...DEFAULT_TRIAL_CAPS,
          planId: PlanId.None,
          status: SubscriptionStatus.Inactive,
        },
      });
    });
  }

  it('reports the cached card for an inactive record that has one', async () => {
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        paymentMethodId: 'pm_cached',
        paymentMethodLast4: '1234',
        paymentMethodBrand: 'mastercard',
        paymentMethodExpMonth: 6,
        paymentMethodExpYear: 2028,
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.None,
        status: SubscriptionStatus.Inactive,
      },
      paymentMethod: {
        id: 'pm_cached',
        last4: '1234',
        brand: 'mastercard',
        expMonth: 6,
        expYear: 2028,
      },
    });
  });

  it('does not call Stripe when the record has no subscription status', async () => {
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionId: 'sub_456',
      }),
    );

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
  });

  describe('an org billed manually', () => {
    // Left over from the trial the org signed up with.
    const leftoverStripeIds = {
      stripeCustomerId: 'cus_any',
      subscriptionId: 'sub_any',
      stripePrice: CACHED_GRANDFATHERED_PRICE,
      currentPeriodStart: '2026-01-01T00:00:00.000Z',
      currentPeriodEnd: '2026-02-01T00:00:00.000Z',
    };

    it('reports the manual plan with no price, period or card', async () => {
      ddbMock
        .on(GetItemCommand)
        .resolves(
          subscriptionItem({ ...leftoverStripeIds, subscriptionStatus: SubscriptionStatus.Manual }),
        );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body))).toStrictEqual({
        subscription: {
          ...DEFAULT_TRIAL_CAPS,
          planId: PlanId.Manual,
          status: SubscriptionStatus.Manual,
        },
      });
    });

    it('hides the contract mark and a leftover card while card setup is off', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          ...leftoverStripeIds,
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
          paymentMethodLast4: '4242',
          paymentMethodBrand: 'visa',
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body))).toStrictEqual({
        subscription: {
          ...DEFAULT_TRIAL_CAPS,
          planId: PlanId.Manual,
          status: SubscriptionStatus.Manual,
        },
      });
      expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    });

    it('reports the contract mark and the cached card while card setup is on, without calling Stripe', async () => {
      process.env.CONTRACT_CARD_SETUP_ENABLED = 'true';
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          ...leftoverStripeIds,
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
          paymentMethodId: 'pm_any',
          paymentMethodLast4: '4242',
          paymentMethodBrand: 'visa',
          paymentMethodExpMonth: 11,
          paymentMethodExpYear: 2030,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body))).toStrictEqual({
        subscription: {
          ...DEFAULT_TRIAL_CAPS,
          planId: PlanId.Manual,
          status: SubscriptionStatus.Manual,
          billingMode: 'contract',
        },
        paymentMethod: {
          id: 'pm_any',
          last4: '4242',
          brand: 'visa',
          expMonth: 11,
          expYear: 2030,
        },
      });
      expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    });

    it('does not look up the leftover Stripe subscription', async () => {
      ddbMock
        .on(GetItemCommand)
        .resolves(
          subscriptionItem({ ...leftoverStripeIds, subscriptionStatus: SubscriptionStatus.Manual }),
        );

      await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    });
  });

  it('never writes to DynamoDB when reporting inactive', async () => {
    ddbMock.on(GetItemCommand).resolves(subscriptionItem({ stripeCustomerId: 'cus_123' }));

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  // Records with a status but no stripeCustomerId exist in production (webhook
  // upserts that never read the local record). They must report their STORED
  // status — not a hardcoded trial. planId follows the buildBillingResponse
  // mapping.
  //
  // Two writer shapes produce them, and a `subscriptionId` is what tells them
  // apart — so the cases below deliberately cover both:
  //   - WITH subscriptionId — `handleSubscriptionUpdate` → `updateBillingRecord`
  //     resolves the userId from Stripe metadata and writes subscriptionId +
  //     status without ever reading the local record.
  //   - WITHOUT subscriptionId — `handlePaymentFailed` (→ past_due) and
  //     `handlePaymentSucceeded` (→ active) write ONLY a status plus a payment
  //     timestamp. So a past_due record with no linked subscription is a real
  //     production shape, not an incomplete fixture: the invoice webhook never
  //     had a subscription id in hand to write.
  const trialEndsAtStored = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const graceEndsAtStored = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
  const orphanRecordCases: Record<
    string,
    { record: Record<string, unknown>; expected: Record<string, unknown> }
  > = {
    active: {
      record: { subscriptionStatus: SubscriptionStatus.Active, subscriptionId: 'sub_456' },
      expected: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Active,
      },
    },
    // handlePaymentFailed's exact write shape: status + failure timestamp only.
    past_due: {
      record: {
        subscriptionStatus: SubscriptionStatus.PastDue,
        lastPaymentFailedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      },
      expected: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.PastDue,
      },
    },
    grace_period: {
      record: {
        subscriptionStatus: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: graceEndsAtStored,
      },
      expected: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: graceEndsAtStored,
      },
    },
    trialing: {
      record: {
        subscriptionStatus: SubscriptionStatus.Trialing,
        subscriptionId: 'sub_456',
        trialEndsAt: trialEndsAtStored,
      },
      expected: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.FreeTrial,
        status: SubscriptionStatus.Trialing,
        trialEndsAt: trialEndsAtStored,
      },
    },
  };
  for (const [status, { record, expected }] of Object.entries(orphanRecordCases)) {
    it(`reports the stored ${status} status for a record with no Stripe customer`, async () => {
      ddbMock.on(GetItemCommand).resolves(subscriptionItem(record));

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(String(result.body));
      expect(body).toStrictEqual({ subscription: expected });
    });
  }

  it('reports the cached minimum for a record with no Stripe customer', async () => {
    // No Stripe customer means no live price to read, but the cached snapshot
    // is still authoritative for what the customer is billed — reporting no
    // minimum here would understate it.
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        subscriptionStatus: SubscriptionStatus.Active,
        stripePrice: CACHED_TIERED_PRICE,
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      monthlyMinimumCents: 499,
      pricePerTbCents: 499,
    });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
  });

  it('reports no minimum for a record with neither a Stripe customer nor a cached price', async () => {
    // Factual, not a fabrication: with no Stripe customer there is no
    // subscription for a minimum to be billed on.
    ddbMock
      .on(GetItemCommand)
      .resolves(subscriptionItem({ subscriptionStatus: SubscriptionStatus.Active }));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.monthlyMinimumCents).toBeUndefined();
  });

  it('does not call Stripe for a record with a status but no Stripe customer', async () => {
    // Even with a subscriptionId on the record there is no customer id to look
    // up, so this branch must stay Stripe-free.
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        subscriptionStatus: SubscriptionStatus.Active,
        subscriptionId: 'sub_456',
      }),
    );

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
  });

  it('reports the recorded trial when the record has no Stripe customer', async () => {
    const trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt,
      }),
    );

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.FreeTrial,
        status: SubscriptionStatus.Trialing,
        trialEndsAt,
      },
    });
  });

  it('transitions expired trial to grace_period (no stripe customer)', async () => {
    const expiredTrialEndsAt = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt: expiredTrialEndsAt,
      }),
    );
    ddbMock.on(UpdateItemCommand).resolves({});

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.GracePeriod,
        trialEndsAt: expiredTrialEndsAt,
        gracePeriodEndsAt: expect.any(String),
      },
    });

    // The lazy trial→grace transition persists on the org row: leaving it on
    // the expired trial would report a trial the account does not hold.
    expect(updatedKeys()).toStrictEqual([ORG_KEY.pk.S]);
  });

  it('returns active subscription with payment method from Stripe', async () => {
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionId: 'sub_456',
        subscriptionStatus: SubscriptionStatus.Active,
        currentPeriodEnd: '2026-04-01T00:00:00Z',
      }),
    );

    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription(GRANDFATHERED_PRICE, {
        default_payment_method: {
          id: 'pm_789',
          card: {
            last4: '4242',
            brand: 'visa',
            exp_month: 12,
            exp_year: 2027,
          },
        },
      }),
    );

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Active,
        currentPeriodEnd: '2026-04-01T00:00:00Z',
        pricePerTbCents: 499,
      },
      paymentMethod: {
        id: 'pm_789',
        last4: '4242',
        brand: 'visa',
        expMonth: 12,
        expYear: 2027,
      },
    });
  });

  it('falls back to cached payment method when Stripe fetch fails', async () => {
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionId: 'sub_456',
        subscriptionStatus: SubscriptionStatus.Active,
        stripePrice: CACHED_GRANDFATHERED_PRICE,
        paymentMethodId: 'pm_cached',
        paymentMethodLast4: '1234',
        paymentMethodBrand: 'mastercard',
        paymentMethodExpMonth: 6,
        paymentMethodExpYear: 2028,
      }),
    );

    mockSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Active,
        pricePerTbCents: 499,
      },
      paymentMethod: {
        id: 'pm_cached',
        last4: '1234',
        brand: 'mastercard',
        expMonth: 6,
        expYear: 2028,
      },
    });
  });

  it('transitions expired trial to grace_period (with stripe customer)', async () => {
    const expiredTrialEndsAt = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt: expiredTrialEndsAt,
      }),
    );
    ddbMock.on(UpdateItemCommand).resolves({});

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.GracePeriod,
        trialEndsAt: expiredTrialEndsAt,
        gracePeriodEndsAt: expect.any(String),
      },
    });

    expect(updatedKeys()).toStrictEqual([ORG_KEY.pk.S]);
  });

  it('persists the grace_period transition onto the row it just read', async () => {
    // Guarded on the row existing: this is an update to a record the request
    // read a moment ago, never a reason to create one.
    const expiredTrialEndsAt = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt: expiredTrialEndsAt,
      }),
    );
    ddbMock.on(UpdateItemCommand).resolves({});

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const updates = ddbMock.commandCalls(UpdateItemCommand);
    expect(updates).toHaveLength(1);
    const input = updates.at(0)?.args.at(0)?.input;
    expect(input?.Key).toStrictEqual(ORG_KEY);
    expect(input?.ConditionExpression).toBe('attribute_exists(pk)');
    expect(input?.UpdateExpression).toBe(
      'SET subscriptionStatus = :status, gracePeriodEndsAt = :grace, updatedAt = :now',
    );
    expect(input?.ExpressionAttributeValues?.[':status']).toEqual({
      S: SubscriptionStatus.GracePeriod,
    });
  });

  it('reports expired grace_period as canceled but does NOT persist the transition', async () => {
    const expiredGracePeriod = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionStatus: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: expiredGracePeriod,
      }),
    );
    ddbMock.on(UpdateItemCommand).resolves({});

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Canceled,
        gracePeriodEndsAt: expiredGracePeriod,
      },
    });

    // Surfaces `canceled` in the response, but must NOT write it: the record
    // stays `grace_period` so the grace-period-enforcer still disables the
    // tenant. Persisting `canceled` here would hide it from the enforcer.
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('returns no paymentMethod when none exists', async () => {
    ddbMock.on(GetItemCommand).resolves(
      subscriptionItem({
        stripeCustomerId: 'cus_123',
        subscriptionStatus: SubscriptionStatus.Active,
      }),
    );

    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(GRANDFATHERED_PRICE));

    const event = buildEvent({ userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body).toStrictEqual({
      subscription: {
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Active,
      },
    });
  });

  it('reports the monthly minimum from the tiered price first tier', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      monthlyMinimumCents: 499,
      pricePerTbCents: 499,
    });
  });

  it('reports the monthly minimum when the flat fee is only set as a decimal', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({
        ...TIERED_PRICE,
        tiers: [
          {
            up_to: 1000,
            flat_amount: null,
            flat_amount_decimal: '499',
            unit_amount: 0,
            unit_amount_decimal: '0',
          },
          ...TIERED_PRICE.tiers.slice(1),
        ],
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.monthlyMinimumCents).toBe(499);
  });

  it('omits the monthly minimum when the first tier charges per unit with no flat fee', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({
        ...TIERED_PRICE,
        tiers: [
          {
            up_to: 1000,
            flat_amount: null,
            flat_amount_decimal: null,
            unit_amount: 0,
            unit_amount_decimal: '0.499',
          },
          ...TIERED_PRICE.tiers.slice(1),
        ],
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.monthlyMinimumCents).toBeUndefined();
  });

  it('omits the monthly minimum for a volume-tiered price', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({ ...TIERED_PRICE, tiers_mode: 'volume' }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    // Volume tiering picks one tier by total usage, so neither a minimum nor a
    // single rate would be true of it.
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
    });
  });

  // Neither value existed in Stripe when this code was written.
  it.each([
    ['billing scheme', { billing_scheme: 'any-new-scheme' }],
    ['tiers mode', { tiers_mode: 'any-new-mode' }],
  ])(
    'reports neither a minimum nor a rate for a %s the console does not know',
    async (_, unknownField) => {
      ddbMock.on(GetItemCommand).resolves(activeRecordWith());
      ddbMock.on(UpdateItemCommand).resolves({});
      mockSubscriptionsRetrieve.mockResolvedValue(
        stripeSubscription({ ...TIERED_PRICE, ...unknownField }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toStrictEqual({
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.PayAsYouGo,
        status: SubscriptionStatus.Active,
      });
    },
  );

  const missingTiersCases: Record<string, unknown> = {
    'the tiers are missing': undefined,
    'the tiers are empty': [],
  };
  for (const [description, tiers] of Object.entries(missingTiersCases)) {
    it(`fails when a graduated price has no first tier because ${description}`, async () => {
      ddbMock.on(GetItemCommand).resolves(activeRecordWith());
      ddbMock.on(UpdateItemCommand).resolves({});
      mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription({ ...TIERED_PRICE, tiers }));

      await expect(baseHandler(buildEvent({ userInfo: USER_INFO }))).rejects.toThrow(
        `Graduated price ${TIERED_PRICE.id} has no tiers`,
      );
    });
  }

  it('fails when the first tier flat amount decimal is not a number', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({
        ...TIERED_PRICE,
        tiers: [{ ...TIERED_PRICE.tiers[0], flat_amount_decimal: 'not-a-number' }],
      }),
    );

    await expect(baseHandler(buildEvent({ userInfo: USER_INFO }))).rejects.toThrow(
      'Stripe amount decimal is not a number: "not-a-number"',
    );
  });

  it('omits the monthly minimum for a grandfathered per-unit price', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(GRANDFATHERED_PRICE));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    // No minimum, but the per-unit rate is exact, so it is reported: this
    // customer really is billed $4.99 a TB with no floor under it.
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      pricePerTbCents: 499,
    });
  });

  it('reports the monthly minimum while trialing on the tiered price', async () => {
    const trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    ddbMock
      .on(GetItemCommand)
      .resolves(activeRecordWith({ subscriptionStatus: SubscriptionStatus.Trialing, trialEndsAt }));
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.FreeTrial,
      status: SubscriptionStatus.Trialing,
      trialEndsAt,
      monthlyMinimumCents: 499,
      pricePerTbCents: 499,
    });
  });

  it('caches only the immutable price fields, dropping the mutable cosmetic ones', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(storedStripePrice()).toStrictEqual(CACHED_TIERED_PRICE);
  });

  // -------------------------------------------------------------------------
  // What the customer's plan is called, and what it charges
  // -------------------------------------------------------------------------

  /** A negotiated plan's product as Stripe returns it once expanded. */
  const EXPANDED_PRODUCT = {
    id: PRODUCT_ID,
    object: 'product',
    name: 'any internal name',
    active: true,
    metadata: { display_name: 'Business' },
  };

  it('reports both ends of the billing period when the record holds them', async () => {
    ddbMock.on(GetItemCommand).resolves(
      activeRecordWith({
        currentPeriodStart: '2026-03-01T00:00:00Z',
        currentPeriodEnd: '2026-04-01T00:00:00Z',
      }),
    );
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.currentPeriodStart).toBe('2026-03-01T00:00:00Z');
    expect(body.subscription.currentPeriodEnd).toBe('2026-04-01T00:00:00Z');
  });

  it('omits the period start for a record written before it was stored', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.currentPeriodStart).toBeUndefined();
  });

  it("reports the plan name from the product's display_name metadata", async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({ ...TIERED_PRICE, product: EXPANDED_PRODUCT }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.planName).toBe('Business');
  });

  it("does not surface the product's own name when the product has no display_name", async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({
        ...TIERED_PRICE,
        // Any self-serve price, the current one or one a customer is
        // grandfathered on: its product carries no display_name.
        id: 'price_any_old',
        product: { id: PRODUCT_ID, object: 'product', name: 'Fil ONE Storage (GB)', metadata: {} },
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.planName).toBeUndefined();
  });

  it('does not surface a product name cached before display_name was read', async () => {
    ddbMock.on(GetItemCommand).resolves(
      activeRecordWith({
        stripePrice: { ...CACHED_TIERED_PRICE, product_name: 'Fil ONE Storage (GB)' },
      }),
    );
    mockSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.planName).toBeUndefined();
  });

  it('caches the plan name, so an outage does not cost the customer their plan name', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({ ...TIERED_PRICE, product: EXPANDED_PRODUCT }),
    );

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(storedStripePrice()).toStrictEqual({
      ...CACHED_TIERED_PRICE,
      plan_display_name: 'Business',
    });
  });

  it('refreshes the cache when display_name is set on the product of an unchanged price', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({ ...TIERED_PRICE, product: EXPANDED_PRODUCT }),
    );

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(storedStripePrice()).toStrictEqual({
      ...CACHED_TIERED_PRICE,
      plan_display_name: 'Business',
    });
  });

  it('serves the cached plan name when Stripe is unreachable', async () => {
    ddbMock.on(GetItemCommand).resolves(
      activeRecordWith({
        stripePrice: { ...CACHED_TIERED_PRICE, plan_display_name: 'Business' },
      }),
    );
    mockSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.planName).toBe('Business');
  });

  it('reports a negotiated per-unit rate rather than the list one', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    // $3.20 per TB, quoted per GB the way Stripe meters it.
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({ ...GRANDFATHERED_PRICE, unit_amount_decimal: '0.32' }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.pricePerTbCents).toBe(320);
  });

  it('reports no rate for a graduated price whose usage tiers step', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    ddbMock.on(UpdateItemCommand).resolves({});
    // The shape a volume deal usually takes: cheaper the more you store, so no
    // single number is the rate.
    mockSubscriptionsRetrieve.mockResolvedValue(
      stripeSubscription({
        ...TIERED_PRICE,
        tiers: [
          TIERED_PRICE.tiers[0],
          {
            up_to: 50_000,
            flat_amount: null,
            flat_amount_decimal: null,
            unit_amount: null,
            unit_amount_decimal: '0.4',
          },
          {
            up_to: null,
            flat_amount: null,
            flat_amount_decimal: null,
            unit_amount: null,
            unit_amount_decimal: '0.3',
          },
        ],
      }),
    );

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription.pricePerTbCents).toBeUndefined();
    // The minimum is still a fact, and still reported.
    expect(body.subscription.monthlyMinimumCents).toBe(499);
  });

  it('does not rewrite the cached price when the price is unchanged', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('rewrites the cached price when the org moved to a different price', async () => {
    ddbMock
      .on(GetItemCommand)
      .resolves(activeRecordWith({ stripePrice: CACHED_GRANDFATHERED_PRICE }));
    ddbMock.on(UpdateItemCommand).resolves({});
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(storedStripePrice()).toStrictEqual(CACHED_TIERED_PRICE);
  });

  it('serves the minimum from the cached price when Stripe fetch fails', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
    mockSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      monthlyMinimumCents: 499,
      pricePerTbCents: 499,
    });
  });

  it('fails with 502 when Stripe fetch fails and no price is cached', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    mockSubscriptionsRetrieve.mockRejectedValue(new Error('Stripe unavailable'));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(result.statusCode).toBe(502);
  });

  it('reports no minimum when the subscription is gone from Stripe', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith());
    mockSubscriptionsRetrieve.mockRejectedValue(stripeResourceMissing());

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
    });
  });

  it('serves the cached minimum when the subscription is gone from Stripe', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
    mockSubscriptionsRetrieve.mockRejectedValue(stripeResourceMissing());

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      monthlyMinimumCents: 499,
      pricePerTbCents: 499,
    });
  });

  it('expands the price tiers when retrieving the Stripe subscription', async () => {
    ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
    mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE));

    await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_456', {
      expand: [
        'default_payment_method',
        'items.data.price.tiers',
        'items.data.price.product',
        'discounts.source.coupon',
        'discounts.promotion_code',
      ],
    });
  });

  describe('discounts', () => {
    /** A subscription discount as Stripe returns it with the coupon and code expanded. */
    function stripeDiscount({
      coupon,
      promotionCode = null,
      end = null,
    }: {
      coupon: Record<string, unknown> | string;
      promotionCode?: Record<string, unknown> | null;
      end?: number | null;
    }) {
      return {
        id: 'di_any',
        object: 'discount',
        source: { type: 'coupon', coupon },
        promotion_code: promotionCode,
        start: 1790000000,
        end,
      };
    }

    function coupon(overrides: Record<string, unknown>) {
      return {
        id: 'any-coupon',
        object: 'coupon',
        percent_off: null,
        amount_off: null,
        duration: 'forever',
        duration_in_months: null,
        ...overrides,
      };
    }

    async function reportedDiscounts(discounts: unknown[]) {
      ddbMock.on(GetItemCommand).resolves(activeRecordWith({ stripePrice: CACHED_TIERED_PRICE }));
      mockSubscriptionsRetrieve.mockResolvedValue(stripeSubscription(TIERED_PRICE, { discounts }));
      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));
      return JSON.parse(String(result.body)).subscription.discounts;
    }

    it('reports a promo code discount with its percentage and end date', async () => {
      const discounts = await reportedDiscounts([
        stripeDiscount({
          coupon: coupon({ percent_off: 20, duration: 'repeating', duration_in_months: 3 }),
          promotionCode: { id: 'promo_any', object: 'promotion_code', code: 'ANY-CODE' },
          end: 1797776000,
        }),
      ]);

      expect(discounts).toStrictEqual([
        {
          promotionCode: 'ANY-CODE',
          duration: 'repeating',
          durationInMonths: 3,
          endsAt: new Date(1797776000 * 1000).toISOString(),
          percentOff: 20,
        },
      ]);
    });

    it('reports a fixed-amount coupon applied in Stripe without a promo code', async () => {
      const discounts = await reportedDiscounts([
        stripeDiscount({ coupon: coupon({ amount_off: 1000, duration: 'once' }) }),
      ]);

      expect(discounts).toStrictEqual([{ duration: 'once', amountOffCents: 1000 }]);
    });

    it('omits discounts when the subscription carries none', async () => {
      expect(await reportedDiscounts([])).toBeUndefined();
    });

    it.each([
      ['the discount itself was not expanded', 'di_unexpanded'],
      ['its coupon was not expanded', stripeDiscount({ coupon: 'any-coupon' })],
      [
        'its coupon has a duration the console cannot word',
        stripeDiscount({ coupon: coupon({ percent_off: 20, duration: 'any-future-kind' }) }),
      ],
    ])('leaves out a discount when %s', async (_case, discount) => {
      expect(await reportedDiscounts([discount])).toBeUndefined();
    });
  });

  describe('the trial claim, on the call the dashboard makes first', () => {
    // The ADR promises an organic signup holds a trial by its first API call.
    // No subscription guard runs on this route, so if the claim did not fire
    // here the account would read inactive until the user happened to touch a
    // gated one — and the console shows them a dead dashboard until then.

    /** The claim wrote a trial; the re-read finds it. */
    function trialArrivesOnClaim() {
      mockClaimTrialIfEligible.mockImplementation(async () => {
        ddbMock.on(GetItemCommand).resolves(
          subscriptionItem({
            subscriptionStatus: SubscriptionStatus.Trialing,
            trialEndsAt: '2099-01-01T00:00:00.000Z',
          }),
        );
        return 'claimed';
      });
    }

    it('claims the trial for a fresh signup and reports it as trialing', async () => {
      ddbMock.on(GetItemCommand).resolves({});
      trialArrivesOnClaim();

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(mockClaimTrialIfEligible).toHaveBeenCalledOnce();
      const body = JSON.parse(String(result.body));
      expect(body.subscription).toMatchObject({
        ...DEFAULT_TRIAL_CAPS,
        planId: PlanId.FreeTrial,
        status: SubscriptionStatus.Trialing,
        trialEndsAt: '2099-01-01T00:00:00.000Z',
      });
    });

    it('claims it onto the customer mapping an abandoned payment modal left behind', async () => {
      // create-setup-intent writes a row with a Stripe customer and nothing
      // else. Opening the payment form and closing it must not forfeit the
      // trial for good.
      ddbMock.on(GetItemCommand).resolves(subscriptionItem({ stripeCustomerId: 'cus_123' }));
      trialArrivesOnClaim();

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(mockClaimTrialIfEligible).toHaveBeenCalledOnce();
      const body = JSON.parse(String(result.body));
      expect(body.subscription).toMatchObject({ status: SubscriptionStatus.Trialing });
    });

    it.each(['not-own-org', 'not-entitled', 'api-key-session'] as const)(
      'reports inactive, without writing, when the claim answers %s',
      async (outcome) => {
        ddbMock.on(GetItemCommand).resolves({});
        mockClaimTrialIfEligible.mockResolvedValue(outcome);

        const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

        const body = JSON.parse(String(result.body));
        expect(body.subscription).toStrictEqual({
          ...DEFAULT_TRIAL_CAPS,
          planId: PlanId.None,
          status: SubscriptionStatus.Inactive,
        });
        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      },
    );

    it('leaves a record that already holds a subscription alone', async () => {
      ddbMock
        .on(GetItemCommand)
        .resolves(subscriptionItem({ subscriptionStatus: SubscriptionStatus.Canceled }));

      await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(mockClaimTrialIfEligible).not.toHaveBeenCalled();
    });
  });

  it('queries DynamoDB once, on the org key', async () => {
    ddbMock.on(GetItemCommand).resolves({});

    const event = buildEvent({ userInfo: USER_INFO });
    await baseHandler(event);

    const calls = ddbMock.commandCalls(GetItemCommand);
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.args.at(0)?.input).toStrictEqual({
      TableName: 'BillingTable',
      Key: ORG_KEY,
    });
  });

  it("reports the org row rather than the caller's own legacy row", async () => {
    // Billing belongs to the org, so a legacy row the caller happens to own
    // cannot answer in the org row's place: the single read never touches it.
    ddbMock
      .on(GetItemCommand, { Key: ORG_KEY })
      .resolves(subscriptionItem({ subscriptionStatus: SubscriptionStatus.Active }));
    ddbMock
      .on(GetItemCommand, { Key: LEGACY_KEY })
      .resolves(legacySubscriptionItem({ subscriptionStatus: SubscriptionStatus.Canceled }));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
    });
  });

  it('reports the org subscription to a member who holds no billing row of their own', async () => {
    // What riding the org's subscription means: a second member has no
    // CUSTOMER# row anywhere, and still sees the plan the org pays for.
    const member = { userId: 'user-2', orgId: USER_INFO.orgId };
    ddbMock
      .on(GetItemCommand, { Key: ORG_KEY })
      .resolves(subscriptionItem({ subscriptionStatus: SubscriptionStatus.Active }));

    const result = await baseHandler(buildEvent({ userInfo: member }));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
    });
  });

  it('reports inactive when the caller has only a legacy row', async () => {
    // A `CUSTOMER#` row the cleanup step missed is not entitlement: nothing
    // reads it, so the org holds no subscription.
    ddbMock.on(GetItemCommand, { Key: ORG_KEY }).resolves({});
    ddbMock
      .on(GetItemCommand, { Key: LEGACY_KEY })
      .resolves(legacySubscriptionItem({ subscriptionStatus: SubscriptionStatus.Active }));

    const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(String(result.body));
    expect(body.subscription).toStrictEqual({
      ...DEFAULT_TRIAL_CAPS,
      planId: PlanId.None,
      status: SubscriptionStatus.Inactive,
    });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
  });

  describe('trial cap overrides', () => {
    const storedTrialEndsAt = '2099-01-01T00:00:00.000Z';

    it('reports the default caps when the billing row has neither attribute', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialEndsAt: storedTrialEndsAt,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        status: SubscriptionStatus.Trialing,
        trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });

    it('reports the caps stored on the billing row', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialEndsAt: storedTrialEndsAt,
          trialStorageLimitBytes: 5_000_000_000_000,
          trialEgressLimitBytes: 500_000_000_000,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: 5_000_000_000_000,
        trialEgressLimitBytes: 500_000_000_000,
      });
    });

    it('reports a zero storage cap, which is a stored byte count', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialStorageLimitBytes: 0,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: 0,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });

    it('reports the default caps when the stored overrides are negative', async () => {
      // -1 is the unlimited sentinel, not a byte count.
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialStorageLimitBytes: -1,
          trialEgressLimitBytes: -1,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });

    it('reports an egress override and the default storage cap', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialEgressLimitBytes: 500_000_000_000,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
        trialEgressLimitBytes: 500_000_000_000,
      });
    });

    it('reports a storage override and the default egress cap', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialStorageLimitBytes: 5_000_000_000_000,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: 5_000_000_000_000,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });

    it('reports the default storage cap when the stored override is not a number', async () => {
      // A string is not a byte count. The row still answers; that cap stays the default.
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Trialing,
          trialStorageLimitBytes: 'not-bytes',
          trialEgressLimitBytes: 500_000_000_000,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
        trialEgressLimitBytes: 500_000_000_000,
      });
    });

    it('reports the effective caps for a paid account, so a later reader can show them', async () => {
      ddbMock.on(GetItemCommand).resolves(
        subscriptionItem({
          subscriptionStatus: SubscriptionStatus.Active,
          trialStorageLimitBytes: 5_000_000_000_000,
        }),
      );

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        status: SubscriptionStatus.Active,
        trialStorageLimitBytes: 5_000_000_000_000,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });

    it('reports the default caps when the account has no billing row', async () => {
      ddbMock.on(GetItemCommand).resolves({});

      const result = await baseHandler(buildEvent({ userInfo: USER_INFO }));

      expect(JSON.parse(String(result.body)).subscription).toMatchObject({
        status: SubscriptionStatus.Inactive,
        trialStorageLimitBytes: TRIAL_STORAGE_LIMIT,
        trialEgressLimitBytes: TRIAL_EGRESS_LIMIT,
      });
    });
  });
});
