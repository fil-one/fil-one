import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';
import { mockClient } from 'aws-sdk-client-mock';
import type Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ContractBillingWriteUnknown,
  buildContractBillingRowUpdate,
  commitContractBillingRow,
} from './contract-conversion-commit.ts';
import {
  ContractSubscriptionRefusal,
  contractCommitRefusalMessage,
  contractSubscriptionRefusalMessage,
  verifyContractSubscription,
  type ContractSubscriptionDeps,
} from './contract-conversion.ts';
import * as contractConversion from './contract-conversion.ts';
import * as contractConversionCommit from './contract-conversion-commit.ts';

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
  const retrieveMeter = vi.fn(async () => ({ event_name: METER_EVENT, status: 'active' }));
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
  profile: { deleting?: boolean; missing?: boolean; rawDeleting?: AttributeValue } = {},
  raw: Record<string, AttributeValue> = {},
): void {
  ddbMock.on(GetItemCommand).callsFake((input) => {
    if (input.Key?.sk?.S === 'PROFILE') {
      if (profile.missing) return {};
      const item = marshall({ pk: `ORG#${ORG_ID}`, sk: 'PROFILE' });
      if (profile.rawDeleting) item.deleting = profile.rawDeleting;
      else if (profile.deleting) item.deleting = { BOOL: true };
      return { Item: item };
    }
    if (!fields) return {};
    return {
      Item: {
        ...marshall(
          { pk: `ORG#${ORG_ID}`, sk: 'SUBSCRIPTION', orgId: ORG_ID, ...fields },
          { removeUndefinedValues: true },
        ),
        ...raw,
      },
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
      storedStripeCustomerId: CUSTOMER_ID,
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
      subscription: SUBSCRIPTION_ID,
      status: 'open',
      limit: 100,
    });
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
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
        { id: 'in_open', amount: 2500, currency: 'usd', dueDate: DUE_AT, status: 'open' },
        { id: 'in_later', amount: 100, currency: 'eur', status: 'open' },
      ],
    });
    expect(doubles.listSubscriptionItems).toHaveBeenNthCalledWith(2, {
      subscription: SUBSCRIPTION_ID,
      limit: 100,
      starting_after: 'si_base',
    });
    expect(doubles.listInvoices).toHaveBeenNthCalledWith(2, {
      subscription: SUBSCRIPTION_ID,
      status: 'open',
      limit: 100,
      starting_after: 'in_paid',
    });
    expect(doubles.listInvoices.mock.calls).toHaveLength(2);
  });

  it('returns org_deleting when the profile deleting attribute is not a boolean', async () => {
    putRow(ownedRow, { rawDeleting: { S: 'true' } });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(GetItemCommand)[1]?.args[0].input.Key).toStrictEqual(PROFILE_KEY);
  });

  it('returns org_deleting when the billing row has a blank deletedAt', async () => {
    putRow({ ...ownedRow, deletedAt: '' });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
  });

  it('returns org_deleting when deletedAt is present and not a string', async () => {
    putRow(ownedRow, {}, { deletedAt: { BOOL: true } });
    const { doubles, result } = check({});

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.OrgDeleting,
    });
    expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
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

  it.each(['', '   ', '\t'])(
    'returns supplied_customer_blank when the supplied customer id is %j',
    async (stripeCustomerId) => {
      const { doubles, result } = check({ stripeCustomerId });

      await expect(result).resolves.toStrictEqual({
        ok: false,
        reason: ContractSubscriptionRefusal.SuppliedCustomerBlank,
      });
      expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    },
  );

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

  it.each(['   ', 'not-a-subscription', 'sub_', 'sub_has-dash'])(
    'returns invalid_subscription_id when the subscription id is %j',
    async (subscriptionId) => {
      const { doubles, result } = check({ subscriptionId });

      await expect(result).resolves.toStrictEqual({
        ok: false,
        reason: ContractSubscriptionRefusal.InvalidSubscriptionId,
      });
      expect(doubles.retrieveSubscription).not.toHaveBeenCalled();
    },
  );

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

  it('returns subscription_not_convertible when Stripe reports a status that is not in the allow list', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveSubscription.mockResolvedValue(subscription({ status: 'future_status' }));

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.SubscriptionNotConvertible,
    });
    expect(doubles.listInvoices).not.toHaveBeenCalled();
  });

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

  it('returns meter_deactivated when the meter has no status', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveMeter.mockResolvedValue({ event_name: METER_EVENT });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeterDeactivated,
    });
    expect(doubles.listInvoices).not.toHaveBeenCalled();
  });

  it('returns meter_deactivated when the meter is not active', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveMeter.mockResolvedValue({ event_name: METER_EVENT, status: 'inactive' });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.MeterDeactivated,
    });
    expect(doubles.listInvoices).not.toHaveBeenCalled();
  });

  it('returns meter_mismatch when the meter event is not the one the caller reports', async () => {
    const doubles = stripeDoubles();
    doubles.retrieveMeter.mockResolvedValue({ event_name: 'other-meter', status: 'active' });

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
    ['an empty page that still says there is more', { data: [], has_more: true }],
    ['a page whose last item has no id', { data: [meteredPrice(METER_ID, '')], has_more: true }],
    ['the same item cursor again', { data: [meteredPrice(METER_ID, 'si_same')], has_more: true }],
  ])('returns stripe_page_incomplete when Stripe returns %s', async (_case, page) => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems.mockResolvedValue(page);

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.StripePageIncomplete,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns stripe_page_incomplete when has_more is not a boolean', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems
      .mockResolvedValueOnce({
        data: [meteredPrice(METER_ID, 'si_one')],
        has_more: 'false',
      } as never)
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_two')], has_more: false });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.StripePageIncomplete,
    });
    expect(doubles.listSubscriptionItems).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns stripe_page_incomplete when a later page repeats an earlier cursor', async () => {
    const doubles = stripeDoubles();
    doubles.listSubscriptionItems
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_first')], has_more: true })
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_second')], has_more: true })
      .mockResolvedValueOnce({ data: [meteredPrice(METER_ID, 'si_first')], has_more: true });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.StripePageIncomplete,
    });
    expect(doubles.retrieveMeter).not.toHaveBeenCalled();
  });

  it('returns stripe_page_incomplete when an invoice page cannot be continued', async () => {
    const doubles = stripeDoubles();
    doubles.listInvoices.mockResolvedValue({ data: [], has_more: true });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.StripePageIncomplete,
    });
  });

  it('returns stripe_page_incomplete when a later invoice page repeats an earlier cursor', async () => {
    const doubles = stripeDoubles();
    const invoice = (id: string) => ({
      id,
      amount_remaining: 100,
      currency: 'usd',
      due_date: null,
      status: 'open',
    });
    doubles.listInvoices
      .mockResolvedValueOnce({ data: [invoice('in_first')], has_more: true })
      .mockResolvedValueOnce({ data: [invoice('in_second')], has_more: true })
      .mockResolvedValueOnce({ data: [invoice('in_first')], has_more: true });

    const { result } = check({ doubles });

    await expect(result).resolves.toStrictEqual({
      ok: false,
      reason: ContractSubscriptionRefusal.StripePageIncomplete,
    });
  });

  it('lists draft invoices on an unpaid subscription and no drafts on an active one', async () => {
    const unpaid = stripeDoubles();
    unpaid.retrieveSubscription.mockResolvedValue(subscription({ status: 'unpaid' }));
    unpaid.listInvoices.mockImplementation(async (params: { status: string }) => {
      if (params.status === 'draft') {
        return {
          data: [
            {
              id: 'in_draft',
              amount_remaining: 500,
              currency: 'usd',
              due_date: null,
              status: 'draft',
            },
          ],
          has_more: false,
        };
      }
      return {
        data: [
          {
            id: 'in_open',
            amount_remaining: 2500,
            currency: 'usd',
            due_date: null,
            status: 'open',
          },
        ],
        has_more: false,
      };
    });

    const { result } = check({ doubles: unpaid });

    await expect(result).resolves.toMatchObject({
      ok: true,
      stripeStatus: 'unpaid',
      openInvoices: [
        { id: 'in_open', amount: 2500, currency: 'usd', status: 'open' },
        { id: 'in_draft', amount: 500, currency: 'usd', status: 'draft' },
      ],
    });
    expect(unpaid.listInvoices).toHaveBeenNthCalledWith(1, {
      subscription: SUBSCRIPTION_ID,
      status: 'open',
      limit: 100,
    });
    expect(unpaid.listInvoices).toHaveBeenNthCalledWith(2, {
      subscription: SUBSCRIPTION_ID,
      status: 'draft',
      limit: 100,
    });
  });

  it.each([
    [ContractSubscriptionRefusal.MissingBillingRow, 'The org has no billing row.'],
    [ContractSubscriptionRefusal.OrgDeleting, 'The org is deleted or being deleted.'],
    [
      ContractSubscriptionRefusal.MissingStripeCustomer,
      'The billing row has no Stripe customer. A missing customer is not a match.',
    ],
    [
      ContractSubscriptionRefusal.SuppliedCustomerBlank,
      'The Stripe customer id is blank. Leave it out, or pass the customer id on the billing row.',
    ],
    [
      ContractSubscriptionRefusal.SuppliedCustomerDiffers,
      'The Stripe customer does not match the billing row.',
    ],
    [
      ContractSubscriptionRefusal.InvalidSubscriptionId,
      'Pass the contract subscription id (sub_ followed by letters and digits).',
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
      'Only a trialing, active, past_due, or unpaid subscription can be converted.',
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
    [
      ContractSubscriptionRefusal.MeterDeactivated,
      'The meter on this subscription is not active, so usage cannot be reported to it.',
    ],
    [ContractSubscriptionRefusal.MeterMismatch, 'The metered item is not on the configured meter.'],
    [
      ContractSubscriptionRefusal.StripePageIncomplete,
      'Stripe returned a page that cannot be continued, so the check stopped instead of treating it as the full list.',
    ],
  ] as const)('describes %s as %s', (reason, message) => {
    expect(contractSubscriptionRefusalMessage(reason)).toBe(message);
  });

  it('describes a changed subscription and a lost write', () => {
    expect(contractCommitRefusalMessage(ContractSubscriptionRefusal.OrgDeleting)).toBe(
      'The org is deleted or being deleted.',
    );
    expect(contractCommitRefusalMessage('subscription_changed')).toBe(
      'The subscription or the billing row changed between the check and the write.',
    );
    expect(contractCommitRefusalMessage('concurrent_change')).toBe(
      'The billing row changed during the write.',
    );
    expect(contractCommitRefusalMessage('transaction_conflict')).toBe(
      'The write conflicted with another change. Run the dry run again.',
    );
  });
});

const CHECK_INPUT = {
  orgId: ORG_ID,
  subscriptionId: SUBSCRIPTION_ID,
  meterEventName: METER_EVENT,
};

describe('buildContractBillingRowUpdate', () => {
  const verified = {
    subscriptionId: SUBSCRIPTION_ID,
    storedStripeCustomerId: CUSTOMER_ID,
    subscriptionStatus: SubscriptionStatus.Manual,
    seenSubscriptionId: SEEN_SUBSCRIPTION_ID,
  };

  it('sets the contract mark and the verified subscription id on a manual row', () => {
    expect(buildContractBillingRowUpdate(verified, NOW)).toStrictEqual({
      UpdateExpression:
        'SET billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
      ExpressionAttributeValues: {
        ':billingMode': { S: BillingMode.Contract },
        ':subscriptionId': { S: SUBSCRIPTION_ID },
        ':now': { S: NOW.toISOString() },
        ':stripeCustomerId': { S: CUSTOMER_ID },
        ':from': { S: SubscriptionStatus.Manual },
        ':seenSubscriptionId': { S: SEEN_SUBSCRIPTION_ID },
      },
    });
  });

  it('sets manual status when the row is not manual yet', () => {
    expect(
      buildContractBillingRowUpdate(
        { ...verified, subscriptionStatus: SubscriptionStatus.GracePeriod },
        NOW,
      ),
    ).toMatchObject({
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

  it('conditions on the subscription id still being absent when the row has none', () => {
    const { seenSubscriptionId: _seen, ...withoutSubscription } = verified;
    const update = buildContractBillingRowUpdate(withoutSubscription, NOW);

    expect(update.ConditionExpression).toBe(
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND attribute_not_exists(subscriptionId) AND attribute_not_exists(billingMode)',
    );
    expect(update.ExpressionAttributeValues).not.toHaveProperty(':seenSubscriptionId');
  });

  it('conditions on the status still being absent when the row has none', () => {
    const { subscriptionStatus: _status, ...withoutStatus } = verified;

    expect(buildContractBillingRowUpdate(withoutStatus, NOW)).toMatchObject({
      UpdateExpression: expect.stringContaining('subscriptionStatus = :to'),
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND attribute_not_exists(subscriptionStatus) AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
    });
  });

  it('conditions on the billing mode that was read', () => {
    expect(
      buildContractBillingRowUpdate({ ...verified, billingMode: BillingMode.Contract }, NOW),
    ).toMatchObject({
      ConditionExpression:
        'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND billingMode = :seenBillingMode',
      ExpressionAttributeValues: { ':seenBillingMode': { S: BillingMode.Contract } },
    });
  });

  it('conditions on a blank or padded stored value instead of treating it as absent', () => {
    const update = buildContractBillingRowUpdate(
      {
        ...verified,
        subscriptionStatus: 'manual ',
        seenSubscriptionId: ' ',
        billingMode: '',
        storedStripeCustomerId: ` ${CUSTOMER_ID} `,
      },
      NOW,
    );

    expect(update.ConditionExpression).toBe(
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND stripeCustomerId = :stripeCustomerId AND subscriptionId = :seenSubscriptionId AND billingMode = :seenBillingMode',
    );
    expect(update.ExpressionAttributeValues).toMatchObject({
      ':from': { S: 'manual ' },
      ':seenSubscriptionId': { S: ' ' },
      ':seenBillingMode': { S: '' },
      ':stripeCustomerId': { S: ` ${CUSTOMER_ID} ` },
    });
    expect(update.UpdateExpression).toContain('subscriptionStatus = :to');
  });
});

describe('commitContractBillingRow', () => {
  beforeEach(() => {
    ddbMock.reset();
    putRow(ownedRow);
    ddbMock.on(TransactWriteItemsCommand).resolves({});
  });

  it('does not export a writer that skips the ownership check', () => {
    expect(contractConversion).not.toHaveProperty('writeContractBillingRow');
    expect(contractConversionCommit).not.toHaveProperty('writeContractBillingRow');
  });

  it('writes the dry-run snapshot in one transaction with the profile fence', async () => {
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toMatchObject({ ok: true, openInvoices: [] });

    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
    const items = ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.ConditionCheck).toMatchObject({
      TableName: USER_INFO,
      Key: PROFILE_KEY,
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deleting)',
    });
    expect(items?.[1]?.Update).toMatchObject({
      TableName: TABLE,
      Key: KEY,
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

  it('refuses the write when deletion starts after the check', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    );
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toStrictEqual({ ok: false, reason: ContractSubscriptionRefusal.OrgDeleting });
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
  });

  it('refuses when another operator already converted the row', async () => {
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);
    putRow({
      ...ownedRow,
      subscriptionId: SUBSCRIPTION_ID,
      billingMode: BillingMode.Contract,
    });

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toStrictEqual({ ok: false, reason: 'subscription_changed' });
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(buildContractBillingRowUpdate(verified, NOW)).toMatchObject({
      ConditionExpression: expect.stringContaining(
        'subscriptionId = :seenSubscriptionId AND attribute_not_exists(billingMode)',
      ),
      ExpressionAttributeValues: { ':seenSubscriptionId': { S: SEEN_SUBSCRIPTION_ID } },
    });
  });

  it('does not write a hand-built snapshot the re-check does not match', async () => {
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow({ ...verified, seenSubscriptionId: 'sub_made_up' }, CHECK_INPUT, {
        ...doubles.deps,
        now: NOW,
      }),
    ).resolves.toStrictEqual({ ok: false, reason: 'subscription_changed' });
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('conditions the write on padded and blank stored attributes', async () => {
    putRow({
      stripeCustomerId: ` ${CUSTOMER_ID} `,
      subscriptionStatus: 'manual ',
      subscriptionId: ` ${SEEN_SUBSCRIPTION_ID} `,
      billingMode: '',
    });
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toMatchObject({ ok: true });
    expect(doubles.retrieveCustomer).toHaveBeenCalledWith(CUSTOMER_ID);
    const update =
      ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0].input.TransactItems?.[1]?.Update;
    expect(update?.ExpressionAttributeValues).toMatchObject({
      ':stripeCustomerId': { S: ` ${CUSTOMER_ID} ` },
      ':from': { S: 'manual ' },
      ':seenSubscriptionId': { S: ` ${SEEN_SUBSCRIPTION_ID} ` },
      ':seenBillingMode': { S: '' },
    });
    expect(update?.ConditionExpression).not.toContain('attribute_not_exists(billingMode)');
    expect(update?.ConditionExpression).not.toContain('attribute_not_exists(subscriptionStatus)');
  });

  it('returns concurrent_change when the billing row changes after the re-check', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toStrictEqual({ ok: false, reason: 'concurrent_change' });
  });

  it('returns transaction_conflict when the cancellation is named, not an instance', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects({
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'TransactionConflict' }],
    } as unknown as Error);
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toStrictEqual({ ok: false, reason: 'transaction_conflict' });
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('reports an unmapped cancellation as not written', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects({
      name: 'TransactionCanceledException',
      message: 'cancelled for another code',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ItemCollectionSizeLimitExceeded' }],
    } as unknown as Error);
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    await expect(
      commitContractBillingRow(verified, CHECK_INPUT, { ...doubles.deps, now: NOW }),
    ).resolves.toStrictEqual({ ok: false, reason: 'transaction_canceled' });
    expect(contractCommitRefusalMessage('transaction_canceled')).toBe(
      'The transaction was cancelled. The billing row was not written.',
    );
  });

  it('reports any other send failure as an unknown write and keeps the cause', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(new Error('throttled'));
    const doubles = stripeDoubles();
    const verified = await verifyContractSubscription(CHECK_INPUT, doubles.deps);
    if (!verified.ok) throw new Error(verified.reason);

    const thrown = await commitContractBillingRow(verified, CHECK_INPUT, {
      ...doubles.deps,
      now: NOW,
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ContractBillingWriteUnknown);
    expect(thrown).toMatchObject({
      message: 'The billing write outcome is unknown.',
      cause: { message: 'throttled' },
    });
  });
});
