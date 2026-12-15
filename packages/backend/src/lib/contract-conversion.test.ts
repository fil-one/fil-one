import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';
import { mockClient } from 'aws-sdk-client-mock';
import type Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ContractSubscriptionRefusal,
  contractSubscriptionRefusalMessage,
  verifyContractSubscription,
  writeContractBillingRow,
  type ContractSubscriptionDeps,
} from './contract-conversion.ts';

const ORG_ID = 'any-org';
const CUSTOMER_ID = 'cus_any';
const OTHER_CUSTOMER_ID = 'cus_other';
const SUBSCRIPTION_ID = 'sub_contract';
const SEEN_SUBSCRIPTION_ID = 'sub_trial';
const METER_ID = 'mtr_any';
const METER_EVENT = 'any-meter';
const TABLE = 'BillingTable';
const USER_INFO = 'UserInfoTable';
const NOW = new Date('2026-11-04T12:00:00.000Z');
const KEY = { pk: { S: `ORG#${ORG_ID}` }, sk: { S: 'SUBSCRIPTION' } };
const PROFILE_KEY = { pk: { S: `ORG#${ORG_ID}` }, sk: { S: 'PROFILE' } };
const DUE_AT = '2025-12-01T00:00:00.000Z';

const ddbMock = mockClient(DynamoDBClient);

function isResourceMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'resource_missing'
  );
}

function missingStripe(): Error {
  return Object.assign(new Error('missing'), { code: 'resource_missing' });
}

function meteredPrice(meter: string | null, id = 'si_meter'): Stripe.SubscriptionItem {
  return {
    id,
    price: {
      id: 'price_any',
      recurring: { usage_type: 'metered', meter },
    },
  } as unknown as Stripe.SubscriptionItem;
}

function licensedPrice(id = 'si_base'): Stripe.SubscriptionItem {
  return {
    id,
    price: { id: 'price_base', recurring: { usage_type: 'licensed' } },
  } as unknown as Stripe.SubscriptionItem;
}

function subscription(overrides: Record<string, unknown> = {}): Stripe.Subscription {
  return {
    id: SUBSCRIPTION_ID,
    status: 'active',
    customer: CUSTOMER_ID,
    items: { data: [licensedPrice(), meteredPrice(METER_ID)] },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

function aliveCustomer(): Stripe.Customer {
  return { id: CUSTOMER_ID } as Stripe.Customer;
}

interface StripeDoubles {
  retrieveSubscription: ReturnType<typeof vi.fn>;
  retrieveCustomer: ReturnType<typeof vi.fn>;
  retrieveMeter: ReturnType<typeof vi.fn>;
  listSubscriptionItems: ReturnType<typeof vi.fn>;
  listInvoices: ReturnType<typeof vi.fn>;
  deps: ContractSubscriptionDeps;
}

function stripeDoubles(): StripeDoubles {
  const retrieveSubscription = vi.fn(async () => subscription());
  const retrieveCustomer = vi.fn(async () => aliveCustomer());
  const retrieveMeter = vi.fn(async () => ({ event_name: METER_EVENT }));
  const listSubscriptionItems = vi.fn(async () => ({
    data: [licensedPrice(), meteredPrice(METER_ID)],
    has_more: false,
  }));
  const listInvoices = vi.fn(async () => ({ data: [], has_more: false }));
  return {
    retrieveSubscription,
    retrieveCustomer,
    retrieveMeter,
    listSubscriptionItems,
    listInvoices,
    deps: {
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      userInfoTableName: USER_INFO,
      stripe: {
        subscriptions: { retrieve: retrieveSubscription },
        customers: { retrieve: retrieveCustomer },
        billing: { meters: { retrieve: retrieveMeter } },
        subscriptionItems: { list: listSubscriptionItems },
        invoices: { list: listInvoices },
      },
      isResourceMissing,
    },
  };
}

function putRow(
  fields: Record<string, unknown> | undefined,
  profile: { deleting?: boolean; missing?: boolean } = {},
): void {
  ddbMock.on(GetItemCommand).callsFake((input) => {
    if (input.Key?.sk?.S === 'PROFILE') {
      if (profile.missing) return {};
      return {
        Item: marshall({
          pk: `ORG#${ORG_ID}`,
          sk: 'PROFILE',
          ...(profile.deleting ? { deleting: true } : {}),
        }),
      };
    }
    if (!fields) return {};
    return {
      Item: marshall(
        { pk: `ORG#${ORG_ID}`, sk: 'SUBSCRIPTION', orgId: ORG_ID, ...fields },
        { removeUndefinedValues: true },
      ),
    };
  });
}

const ownedRow = {
  stripeCustomerId: CUSTOMER_ID,
  subscriptionStatus: SubscriptionStatus.Trialing,
  subscriptionId: SEEN_SUBSCRIPTION_ID,
};

function check(input: {
  subscriptionId?: string;
  stripeCustomerId?: string;
  meterEventName?: string;
  doubles?: StripeDoubles;
}) {
  const doubles = input.doubles ?? stripeDoubles();
  return {
    doubles,
    result: verifyContractSubscription(
      {
        orgId: ORG_ID,
        subscriptionId: input.subscriptionId ?? SUBSCRIPTION_ID,
        ...(input.stripeCustomerId !== undefined
          ? { stripeCustomerId: input.stripeCustomerId }
          : {}),
        meterEventName: input.meterEventName ?? METER_EVENT,
      },
      doubles.deps,
    ),
  };
}

describe('verifyContractSubscription', () => {
  beforeEach(() => {
    ddbMock.reset();
    putRow(ownedRow);
  });

  it('returns the verified subscription when it belongs to the row and bills the configured meter', async () => {
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: true,
      orgId: ORG_ID,
      subscriptionId: SUBSCRIPTION_ID,
      stripeCustomerId: CUSTOMER_ID,
      stripeStatus: 'active',
      openInvoices: [],
      subscriptionStatus: SubscriptionStatus.Trialing,
      seenSubscriptionId: SEEN_SUBSCRIPTION_ID,
    });
    expect(ddbMock.commandCalls(GetItemCommand).map((call) => call.args[0].input)).toStrictEqual([
      { TableName: TABLE, Key: KEY, ConsistentRead: true },
      { TableName: USER_INFO, Key: PROFILE_KEY, ConsistentRead: true },
    ]);
    expect(doubles.retrieveSubscription).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(doubles.retrieveCustomer).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveCustomer).toHaveBeenCalledWith(CUSTOMER_ID);
    expect(doubles.listSubscriptionItems).toHaveBeenCalledTimes(1);
    expect(doubles.listSubscriptionItems).toHaveBeenCalledWith({
      subscription: SUBSCRIPTION_ID,
      limit: 100,
    });
    expect(doubles.retrieveMeter).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveMeter).toHaveBeenCalledWith(METER_ID);
    expect(doubles.listInvoices).toHaveBeenCalledTimes(1);
    expect(doubles.listInvoices).toHaveBeenCalledWith({
      customer: CUSTOMER_ID,
      status: 'open',
      limit: 100,
    });
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('returns the verified subscription when the supplied customer id is the row’s', async () => {
    const { result } = check({ stripeCustomerId: CUSTOMER_ID });

    await expect(result).resolves.toMatchObject({
      ok: true,
      stripeCustomerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
    });
  });

  it('returns the verified subscription when the row is already marked as a contract', async () => {
    putRow({
      ...ownedRow,
      subscriptionStatus: SubscriptionStatus.Manual,
      billingMode: BillingMode.Contract,
    });

    const { result } = check({});

    await expect(result).resolves.toMatchObject({
      ok: true,
      billingMode: BillingMode.Contract,
      subscriptionStatus: SubscriptionStatus.Manual,
    });
  });

  it.each(['unpaid', 'past_due', 'trialing'] as const)(
    'returns the verified subscription when the subscription is %s',
    async (status) => {
      const doubles = stripeDoubles();
      doubles.retrieveSubscription.mockResolvedValue(subscription({ status }));

      const { result } = check({ doubles });

      await expect(result).resolves.toMatchObject({
        ok: true,
        subscriptionId: SUBSCRIPTION_ID,
        stripeStatus: status,
      });
    },
  );

  it('returns the open invoices, including one whose metered item is on a later page', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems
      .mockResolvedValueOnce({ data: [licensedPrice('si_base')], has_more: true })
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_meter')], has_more: false });
    doubles.listInvoices
      .mockResolvedValueOnce({
        data: [
          {
            id: 'in_open',
            amount_remaining: 2500,
            currency: 'usd',
            due_date: Date.parse(DUE_AT) / 1000,
            status: 'open',
          },
          {
            id: 'in_paid',
            amount_remaining: 1,
            currency: 'usd',
            due_date: null,
            status: 'paid',
          },
        ],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: 'in_later',
            amount_remaining: 100,
            currency: 'eur',
            due_date: null,
            status: 'open',
          },
        ],
        has_more: false,
      });

    const { result } = check({ doubles });

    await expect(result).resolves.toMatchObject({
      ok: true,
      openInvoices: [
        { id: 'in_open', amount: 2500, currency: 'usd', dueDate: DUE_AT },
        { id: 'in_later', amount: 100, currency: 'eur' },
      ],
    });
    expect(doubles.listSubscriptionItems).toHaveBeenNthCalledWith(2, {
      subscription: SUBSCRIPTION_ID,
      limit: 100,
      starting_after: 'si_base',
    });
    expect(doubles.listInvoices).toHaveBeenNthCalledWith(2, {
      customer: CUSTOMER_ID,
      status: 'open',
      limit: 100,
      starting_after: 'in_paid',
    });
    expect(doubles.listInvoices.mock.calls).toHaveLength(2);
  });

  it('returns org_deleting when the org profile is marked deleting, before it reads Stripe', async () => {
    putRow(ownedRow, { deleting: true });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('returns org_deleting when the billing row has been scrubbed', async () => {
    putRow({ ...ownedRow, deletedAt: '2026-08-12T00:00:00.000Z' });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
  });

  it('returns org_deleting when the org profile is gone', async () => {
    putRow(ownedRow, { missing: true });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it('returns missing_billing_row when the org has no billing row', async () => {
    putRow(undefined);
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MissingBillingRow,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {}],
    ['blank', { stripeCustomerId: '   ' }],
  ] as const)(
    'returns missing_stripe_customer when the billing row’s Stripe customer is %s',
    async (_case, fields) => {
      putRow({ subscriptionStatus: SubscriptionStatus.Trialing, ...fields });
      const doubles = stripeDoubles();

      await expect(
        verifyContractSubscription(
          { orgId: ORG_ID, subscriptionId: SUBSCRIPTION_ID, meterEventName: METER_EVENT },
          doubles.deps,
        ),
      ).resolves.toStrictEqual({
        ok: false,
        reason: ContractSubscriptionRefusal.MissingStripeCustomer,
      });
      expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    },
  );

  it('returns missing_stripe_customer when a supplied customer id has no row customer to match', async () => {
    putRow({ subscriptionStatus: SubscriptionStatus.Trialing });

    const { doubles, result } = check({ stripeCustomerId: CUSTOMER_ID });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MissingStripeCustomer,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it('returns supplied_customer_differs when the supplied customer id is not the row’s', async () => {
    const { doubles, result } = check({ stripeCustomerId: OTHER_CUSTOMER_ID });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.SuppliedCustomerDiffers,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it('returns subscription_missing when Stripe has no subscription with that id', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockRejectedValue(missingStripe());

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.SubscriptionMissing,
    });
    expect(doubles.retrieveCustomer).not.toHaveBeenCalled();
  });

  it('returns subscription_missing when the subscription id is blank', async () => {
    const { doubles, result } = check({ subscriptionId: '   ' });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.SubscriptionMissing,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['a customer id', 'cus_other' as const],
    ['an expanded customer', { id: 'cus_other' } as const],
    ['absent', null],
  ])('returns wrong_customer when the subscription customer is %s', async (_case, customer) => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(subscription({ customer }));

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.WrongCustomer,
    });
    expect(doubles.retrieveCustomer).not.toHaveBeenCalled();
  });

  it('returns customer_deleted when Stripe says the customer is deleted', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveCustomer.mockResolvedValue({ id: CUSTOMER_ID, deleted: true });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.CustomerDeleted,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns customer_missing when Stripe has no customer with the row’s id', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveCustomer.mockRejectedValue(missingStripe());

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.CustomerMissing,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns subscription_ended when the subscription is canceled', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(subscription({ status: 'canceled' }));

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.SubscriptionEnded,
    });
    expect(doubles.listSubscriptionItems).not.toHaveBeenCalled();
    expect(doubles.listInvoices).not.toHaveBeenCalled();
  });

  it.each(['incomplete', 'incomplete_expired', 'paused'] as const)(
    'returns subscription_not_convertible when the subscription is %s',
    async (status) => {
      const doubles = stripeDoubles();
      doubles.retrieveSubscription.mockResolvedValue(subscription({ status }));

      const { result } = check({ doubles });

      await expect(result).resolves.toStrictEqual({
        ok: false,
        reason: ContractSubscriptionRefusal.SubscriptionNotConvertible,
      });
      expect(doubles.listSubscriptionItems).not.toHaveBeenCalled();
      expect(doubles.listInvoices).not.toHaveBeenCalled();
    },
  );

  it('returns metered_item_missing when the listed items have no metered item', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems.mockResolvedValue({
      data: [licensedPrice()],
      has_more: false,
    });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeteredItemMissing,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
    expect(doubles.listInvoices).not.toHaveBeenCalled();
  });

  it('returns ambiguous_metered_item when two pages each have a metered item', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_one')], has_more: true })
      .mockResolvedValueOnce({ data: [meteredPrice('mtr_other', 'si_two')], has_more: false });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.AmbiguousMeteredItem,
    });
    expect(doubles.listSubscriptionItems).toHaveBeenNthCalledWith(2, {
      subscription: SUBSCRIPTION_ID,
      limit: 100,
      starting_after: 'si_one',
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns meter_missing when the metered item has no meter', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems.mockResolvedValue({
      data: [meteredPrice(null)],
      has_more: false,
    });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeterMissing,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns meter_missing when Stripe no longer has the meter', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveMeter.mockRejectedValue(missingStripe());

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeterMissing,
    });
  });

  it('returns meter_mismatch when the meter event is not the one the caller reports', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveMeter.mockResolvedValue({ event_name: 'other-meter' });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeterMismatch,
    });
  });

  it('throws when the meter event name is missing, before it reads the row', async () => {
    const doubles = stripeDoubles();

    await expect(
      verifyContractSubscription(
        { orgId: ORG_ID, subscriptionId: SUBSCRIPTION_ID, meterEventName: '  ' },
        doubles.deps,
      ),
    ).rejects.toThrow('STRIPE_METER_EVENT_NAME is not set');
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['subscription', 'retrieveSubscription'],
    ['customer', 'retrieveCustomer'],
    ['meter', 'retrieveMeter'],
    ['subscription item page', 'listSubscriptionItems'],
    ['invoice page', 'listInvoices'],
  ] as const)('rethrows a %s lookup that failed for another reason', async (_case, method) => {
    const doubles = stripeDoubles();
    doubles[method].mockRejectedValue(new Error('stripe down'));

    await expect(check({ doubles }).result).rejects.toThrow('stripe down');
  });

  it.each([
    [ContractSubscriptionRefusal.MissingBillingRow, 'The org has no billing row.'],
    [ContractSubscriptionRefusal.OrgDeleting, 'The org is deleted or being deleted.'],
    [
      ContractSubscriptionRefusal.MissingStripeCustomer,
      'The billing row has no Stripe customer. A missing customer is not a match.',
    ],
    [
      ContractSubscriptionRefusal.SuppliedCustomerDiffers,
      'The Stripe customer does not match the billing row.',
    ],
    [ContractSubscriptionRefusal.SubscriptionMissing, 'Stripe has no subscription with that id.'],
    [
      ContractSubscriptionRefusal.WrongCustomer,
      'The subscription belongs to a different Stripe customer.',
    ],
    [ContractSubscriptionRefusal.CustomerDeleted, 'The Stripe customer is deleted.'],
    [
      ContractSubscriptionRefusal.CustomerMissing,
      "Stripe has no customer with the billing row's id.",
    ],
    [ContractSubscriptionRefusal.SubscriptionEnded, 'The subscription has ended.'],
    [
      ContractSubscriptionRefusal.SubscriptionNotConvertible,
      'The subscription is incomplete, incomplete_expired, or paused, so it cannot be converted.',
    ],
    [ContractSubscriptionRefusal.MeteredItemMissing, 'The subscription has no metered item.'],
    [
      ContractSubscriptionRefusal.AmbiguousMeteredItem,
      'The subscription has more than one metered item.',
    ],
    [
      ContractSubscriptionRefusal.MeterMissing,
      'The metered item has no meter the usage worker reports to.',
    ],
    [ContractSubscriptionRefusal.MeterMismatch, 'The metered item is not on the configured meter.'],
  ] as const)('describes %s as %s', (reason, message) => {
    expect(contractSubscriptionRefusalMessage(reason)).toBe(message);
  });
});

describe('writeContractBillingRow', () => {
  const verified = {
    ok: true as const,
    orgId: ORG_ID,
    subscriptionId: SUBSCRIPTION_ID,
    stripeCustomerId: CUSTOMER_ID,
    stripeStatus: 'active',
    openInvoices: [],
    subscriptionStatus: SubscriptionStatus.Manual,
    seenSubscriptionId: SEEN_SUBSCRIPTION_ID,
  };

  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(UpdateItemCommand).resolves({});
  });

  it('sets the contract mark and the verified subscription id on a manual row in one write', async () => {
    await expect(
      writeContractBillingRow(verified, {
        dynamo: new DynamoDBClient({}),
        billingTableName: TABLE,
        now: NOW,
      }),
    ).resolves.toStrictEqual({ ok: true });

    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input).toStrictEqual({
      TableName: TABLE,
      Key: KEY,
      UpdateExpression:
        'SET billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
      ExpressionAttributeValues: {
        ':billingMode': { S: BillingMode.Contract },
        ':subscriptionId': { S: SUBSCRIPTION_ID },
        ':now': { S: NOW.toISOString() },
        ':from': { S: SubscriptionStatus.Manual },
        ':stripeCustomerId': { S: CUSTOMER_ID },
        ':seenSubscriptionId': { S: SEEN_SUBSCRIPTION_ID },
      },
    });
  });

  it('sets manual status when the row is not manual yet', async () => {
    await writeContractBillingRow(
      { ...verified, subscriptionStatus: SubscriptionStatus.GracePeriod },
      { dynamo: new DynamoDBClient({}), billingTableName: TABLE, now: NOW },
    );

    expect(ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input).toMatchObject({
      UpdateExpression:
        'SET subscriptionStatus = :to, billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
      ExpressionAttributeValues: {
        ':to': { S: SubscriptionStatus.Manual },
        ':from': { S: SubscriptionStatus.GracePeriod },
      },
    });
  });

  it('conditions on the subscription id still being absent when the row has none', async () => {
    const { seenSubscriptionId: _seen, ...withoutSubscription } = verified;

    await writeContractBillingRow(withoutSubscription, {
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      now: NOW,
    });

    const input = ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe(
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND attribute_not_exists(subscriptionId) AND attribute_not_exists(billingMode)',
    );
    expect(input?.ExpressionAttributeValues).not.toHaveProperty(':seenSubscriptionId');
  });

  it('conditions on the status still being absent when the row has none', async () => {
    const { subscriptionStatus: _status, ...withoutStatus } = verified;

    await writeContractBillingRow(withoutStatus, {
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      now: NOW,
    });

    expect(ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input).toMatchObject({
      UpdateExpression: expect.stringContaining('subscriptionStatus = :to'),
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND attribute_not_exists(subscriptionStatus) AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
    });
  });

  it('conditions on the billing mode that was read', async () => {
    await writeContractBillingRow(
      { ...verified, billingMode: BillingMode.Contract },
      { dynamo: new DynamoDBClient({}), billingTableName: TABLE, now: NOW },
    );

    expect(ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input).toMatchObject({
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND billingMode = :seenBillingMode',
      ExpressionAttributeValues: { ':seenBillingMode': { S: BillingMode.Contract } },
    });
  });

  it('returns concurrent_change when the conditional write loses a race', async () => {
    ddbMock
      .on(UpdateItemCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'changed', $metadata: {} }));

    await expect(
      writeContractBillingRow(verified, {
        dynamo: new DynamoDBClient({}),
        billingTableName: TABLE,
        now: NOW,
      }),
    ).resolves.toStrictEqual({ ok: false, reason: 'concurrent_change' });
  });

  it('rethrows a write that failed for another reason', async () => {
    ddbMock.on(UpdateItemCommand).rejects(new Error('throttled'));

    await expect(
      writeContractBillingRow(verified, {
        dynamo: new DynamoDBClient({}),
        billingTableName: TABLE,
        now: NOW,
      }),
    ).rejects.toThrow('throttled');
  });
});

describe('verifyContractSubscription then writeContractBillingRow', () => {
  beforeEach(() => ddbMock.reset());

  it('writes the customer and subscription id from the check, not a later guess', async () => {
    putRow(ownedRow);
    ddbMock.on(UpdateItemCommand).resolves({});
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(
      { orgId: ORG_ID, subscriptionId: SUBSCRIPTION_ID, meterEventName: METER_EVENT },
      doubles.deps,
    );
    if (!verified.ok) throw new Error(verified.reason);

    await writeContractBillingRow(verified, {
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      now: NOW,
    });

    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input).toMatchObject({
      ConditionExpression: expect.stringContaining('attribute_not_exists(billingMode)'),
      ExpressionAttributeValues: {
        ':subscriptionId': { S: SUBSCRIPTION_ID },
        ':stripeCustomerId': { S: CUSTOMER_ID },
        ':seenSubscriptionId': { S: SEEN_SUBSCRIPTION_ID },
        ':from': { S: SubscriptionStatus.Trialing },
        ':to': { S: SubscriptionStatus.Manual },
      },
    });
  });
});
