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
const NOW = new Date('2026-11-04T12:00:00.000Z');
const KEY = { pk: { S: `ORG#${ORG_ID}` }, sk: { S: 'SUBSCRIPTION' } };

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

function meteredPrice(meter: string | null): Stripe.SubscriptionItem {
  return {
    price: {
      id: 'price_any',
      recurring: { usage_type: 'metered', meter },
    },
  } as unknown as Stripe.SubscriptionItem;
}

function licensedPrice(): Stripe.SubscriptionItem {
  return {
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
  deps: ContractSubscriptionDeps;
}

function stripeDoubles(): StripeDoubles {
  const retrieveSubscription = vi.fn(async () => subscription());
  const retrieveCustomer = vi.fn(async () => aliveCustomer());
  const retrieveMeter = vi.fn(async () => ({ event_name: METER_EVENT }));
  return {
    retrieveSubscription,
    retrieveCustomer,
    retrieveMeter,
    deps: {
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe: {
        subscriptions: { retrieve: retrieveSubscription },
        customers: { retrieve: retrieveCustomer },
        billing: { meters: { retrieve: retrieveMeter } },
      },
      isResourceMissing,
    },
  };
}

function putRow(fields: Record<string, unknown> | undefined): void {
  if (!fields) {
    ddbMock.on(GetItemCommand).resolves({});
    return;
  }
  ddbMock.on(GetItemCommand).resolves({
    Item: marshall(
      { pk: `ORG#${ORG_ID}`, sk: 'SUBSCRIPTION', orgId: ORG_ID, ...fields },
      { removeUndefinedValues: true },
    ),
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
      subscriptionStatus: SubscriptionStatus.Trialing,
      seenSubscriptionId: SEEN_SUBSCRIPTION_ID,
    });
    expect(ddbMock.commandCalls(GetItemCommand)[0]?.args[0].input).toStrictEqual({
      TableName: TABLE,
      Key: KEY,
      ConsistentRead: true,
    });
    expect(doubles.retrieveSubscription).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveSubscription).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(doubles.retrieveCustomer).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveCustomer).toHaveBeenCalledWith(CUSTOMER_ID);
    expect(doubles.retrieveMeter).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveMeter).toHaveBeenCalledWith(METER_ID);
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

  it('returns the verified subscription when the subscription is incomplete and not expired', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(subscription({ status: 'incomplete' }));

    const { result } = check({ doubles });

    await expect(result).resolves.toMatchObject({ ok: true, subscriptionId: SUBSCRIPTION_ID });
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

  it.each(['canceled', 'incomplete_expired'] as const)(
    'returns subscription_ended when the subscription is %s',
    async (status) => {
      const doubles = stripeDoubles();
      doubles.retrieveSubscription.mockResolvedValue(subscription({ status }));

      const { result } = check({ doubles });

      await expect(result).resolves.toStrictEqual({
        ok: false,
        reason: ContractSubscriptionRefusal.SubscriptionEnded,
      });
      expect(doubles.retrieveMeter).not.toHaveBeenCalled();
    },
  );

  it('returns metered_item_missing when the subscription has no metered item', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(
      subscription({ items: { data: [licensedPrice()] } }),
    );

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeteredItemMissing,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns ambiguous_metered_item when the subscription has two metered items', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(
      subscription({ items: { data: [meteredPrice(METER_ID), meteredPrice('mtr_other')] } }),
    );

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.AmbiguousMeteredItem,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns meter_missing when the metered item has no meter', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(
      subscription({ items: { data: [meteredPrice(null)] } }),
    );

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
  ] as const)('rethrows a %s lookup that failed for another reason', async (_case, method) => {
    const doubles = stripeDoubles();
    doubles[method].mockRejectedValue(new Error('stripe down'));

    await expect(check({ doubles }).result).rejects.toThrow('stripe down');
  });

  it.each([
    [ContractSubscriptionRefusal.MissingBillingRow, 'The org has no billing row.'],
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
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId',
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
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId',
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
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND attribute_not_exists(subscriptionId)',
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
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND attribute_not_exists(subscriptionStatus) AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId',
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
