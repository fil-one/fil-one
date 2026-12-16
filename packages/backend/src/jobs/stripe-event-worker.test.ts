import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { SQSEvent } from 'aws-lambda';
import { type MetricEvent, reportMetric } from '../lib/metrics.ts';
import { SubscriptionStatus } from '@filone/shared';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    UserInfoTable: { name: 'UserInfoTable' },
  },
}));

// The orchestrator registry instantiates real clients at import time; mock it
// so the otherwise-real region-helpers module can be loaded below.
vi.mock('../lib/service-orchestrator-registry.ts', () => ({
  getAvailableOrchestrators: () => [],
}));

const mockSyncTenantStatusInProvisionedNetworks = vi.fn();
vi.mock('../lib/region-helpers.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/region-helpers.ts')>()),
  syncTenantStatusInProvisionedNetworks: (...args: unknown[]) =>
    mockSyncTenantStatusInProvisionedNetworks(...args),
}));

const mockCustomersRetrieve = vi.fn();
const mockCustomersUpdate = vi.fn();
const mockPaymentMethodsRetrieve = vi.fn();
const mockSetupIntentsRetrieve = vi.fn();
const mockSubscriptionsRetrieve = vi.fn();
const mockSubscriptionsList = vi.fn();

vi.mock('../lib/stripe-client.ts', () => ({
  getStripeClient: () => ({
    customers: { retrieve: mockCustomersRetrieve, update: mockCustomersUpdate },
    paymentMethods: { retrieve: mockPaymentMethodsRetrieve },
    setupIntents: { retrieve: mockSetupIntentsRetrieve },
    subscriptions: { retrieve: mockSubscriptionsRetrieve, list: mockSubscriptionsList },
    checkout: { sessions: { create: vi.fn() } },
  }),
  isStripeResourceMissing: (err: unknown) =>
    (err as { code?: string } | null)?.code === 'resource_missing',
}));

const { mockLambdaSend } = vi.hoisted(() => ({ mockLambdaSend: vi.fn() }));

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class {
    send(command: unknown) {
      return mockLambdaSend(command);
    }
  },
  InvokeCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

const mockStartDeletion = vi.fn(async (_params: unknown) => undefined);
vi.mock('../lib/deletion-from-stripe.ts', () => ({
  startDeletionFromStripe: (params: unknown) => mockStartDeletion(params),
}));

vi.mock('../lib/metrics.ts', () => ({
  reportMetric: vi.fn(),
}));

const reportMetricMock = vi.mocked(reportMetric);

const ddbMock = mockClient(DynamoDBClient);

import { handler } from './stripe-event-worker.ts';
import {
  BILLING_IDENTITY_PROJECTION,
  CONTRACT_MARK_PROJECTION,
  GRACE_STATE_PROJECTION,
  MissingOrgIdError,
} from '../lib/subscription-store.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TABLE_NAME = 'BillingTable';
const MOCK_USER_ID = 'test-user-uuid';
const MOCK_CUSTOMER_ID = 'cus_test_123';
const MOCK_SUBSCRIPTION_ID = 'sub_test_456';
const MOCK_EVENT_ID = 'evt_test_789';
const MOCK_ORG_ID = 'test-org-uuid';

let currentEvent: unknown = {};

/** Deliver the event set up by setupStripeEvent to the worker as one SQS record. */
function deliver() {
  return handler({ Records: [{ body: JSON.stringify(currentEvent) }] } as unknown as SQSEvent);
}

function mockSubscription(overrides?: Record<string, unknown>) {
  return {
    id: MOCK_SUBSCRIPTION_ID,
    customer: MOCK_CUSTOMER_ID,
    status: 'active',
    metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
    items: {
      data: [
        {
          current_period_start: 1600000000,
          current_period_end: 1700000000,
        },
      ],
    },
    ...overrides,
  };
}

function mockInvoice(overrides?: Record<string, unknown>) {
  return {
    id: 'in_test_001',
    customer: MOCK_CUSTOMER_ID,
    ...overrides,
  };
}

function setupStripeEvent(type: string, object: unknown) {
  currentEvent = { id: MOCK_EVENT_ID, type, data: { object } };
}

function setupCustomerRetrieve(userId?: string, orgId?: string) {
  mockCustomersRetrieve.mockResolvedValue({
    id: MOCK_CUSTOMER_ID,
    deleted: false,
    metadata: { userId: userId ?? MOCK_USER_ID, orgId: orgId ?? MOCK_ORG_ID },
  });
}

/** A customer whose metadata names no org, so no billing row can be addressed for it. */
function setupCustomerRetrieveWithoutOrg() {
  mockCustomersRetrieve.mockResolvedValue({
    id: MOCK_CUSTOMER_ID,
    deleted: false,
    metadata: { userId: MOCK_USER_ID },
  });
}

/**
 * What the stored billing row names, for the guards that compare it against the
 * event in hand. Keyed on the projection so it does not answer the org-resolution
 * read, which projects `orgId`.
 */
function setupStoredIdentity(identity: { subscriptionId?: string; stripeCustomerId?: string }) {
  ddbMock
    .on(GetItemCommand, { ProjectionExpression: BILLING_IDENTITY_PROJECTION })
    .resolves({ Item: marshall(identity) });
}

/** The row's status and grace fields, which the cancellation reads to size the grace period. */
function setupStoredGraceState(state: {
  subscriptionStatus?: string;
  billingMode?: string;
  subscriptionId?: string;
  canceledAt?: string;
  gracePeriodEndsAt?: string;
  trialEndsAt?: string;
}) {
  ddbMock
    .on(GetItemCommand, { ProjectionExpression: GRACE_STATE_PROJECTION })
    .resolves({ Item: marshall(state) });
}

function setupDeletedCustomerRetrieve() {
  mockCustomersRetrieve.mockResolvedValue({
    id: MOCK_CUSTOMER_ID,
    deleted: true,
  });
}

const MOCK_PM_ID = 'pm_test_abc';
const MOCK_PM_LAST4 = '3184';
const MOCK_PM_BRAND = 'visa';
const MOCK_PM_EXP_MONTH = 12;
const MOCK_PM_EXP_YEAR = 2030;

function mockPaymentMethod(overrides?: Record<string, unknown>) {
  return {
    id: MOCK_PM_ID,
    card: {
      last4: MOCK_PM_LAST4,
      brand: MOCK_PM_BRAND,
      exp_month: MOCK_PM_EXP_MONTH,
      exp_year: MOCK_PM_EXP_YEAR,
    },
    ...overrides,
  };
}

function mockCustomerObject(overrides?: Record<string, unknown>) {
  return {
    id: MOCK_CUSTOMER_ID,
    metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
    invoice_settings: {
      default_payment_method: mockPaymentMethod(),
    },
    ...overrides,
  };
}

function setupPaymentMethodsRetrieve() {
  mockPaymentMethodsRetrieve.mockResolvedValue(mockPaymentMethod());
}

const MOCK_AURORA_TENANT_ID = 'aurora-tenant-123';

// The key every subscription write lands on. The org id in it comes from Stripe
// metadata, which is the only place the webhook can learn it.
const ORG_KEY = { pk: { S: `ORG#${MOCK_ORG_ID}` }, sk: { S: 'SUBSCRIPTION' } };

function updateInputs() {
  return ddbMock.commandCalls(UpdateItemCommand).map((c) => c.args[0].input);
}

function updatedKeys() {
  return updateInputs().map((input) => input.Key);
}

// Per-region failure as reported by syncTenantStatusInProvisionedNetworks,
// which never throws.
function regionSyncFailure(cause: Error) {
  return [
    {
      orchestratorId: 'aurora',
      tenantId: MOCK_AURORA_TENANT_ID,
      outcome: 'error' as const,
      cause,
    },
  ];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('stripe-event-worker handler', () => {
  function dunningEmissions(): MetricEvent[] {
    return reportMetricMock.mock.calls
      .map(([event]) => event)
      .filter((e) => (e as { DunningEscalation?: unknown }).DunningEscalation === 1);
  }

  beforeEach(() => {
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_ALERTS_DM_USER_ID;
    ddbMock.reset();
    ddbMock.on(UpdateItemCommand).resolves({});
    ddbMock.on(GetItemCommand).resolves({ Item: undefined });
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    currentEvent = {};
    mockCustomersRetrieve.mockReset();
    mockCustomersRetrieve.mockResolvedValue({
      id: MOCK_CUSTOMER_ID,
      deleted: false,
      metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
    });
    mockCustomersUpdate.mockReset();
    mockCustomersUpdate.mockResolvedValue({});
    mockSetupIntentsRetrieve.mockReset();
    mockPaymentMethodsRetrieve.mockReset();
    // Stripe holds the subscription as the event describes it, unless a test
    // says the event is stale.
    mockSubscriptionsRetrieve.mockReset();
    mockSubscriptionsRetrieve.mockImplementation(
      async () => (currentEvent as { data: { object: unknown } }).data.object,
    );
    mockSubscriptionsList.mockReset();
    mockSubscriptionsList.mockResolvedValue({ data: [] });
    mockSyncTenantStatusInProvisionedNetworks.mockReset();
    mockSyncTenantStatusInProvisionedNetworks.mockResolvedValue([]);
    mockStartDeletion.mockReset();
    mockLambdaSend.mockReset();
    delete process.env.CONTRACT_CONVERSION_FUNCTION_NAME;
    reportMetricMock.mockReset();
  });

  // -----------------------------------------------------------------------
  // A failed delivery is retried by SQS
  // -----------------------------------------------------------------------
  describe('delivery', () => {
    it('fails the delivery when processing fails, so SQS retries it', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());
      ddbMock.on(UpdateItemCommand).rejects(new Error('DynamoDB error'));

      await expect(deliver()).rejects.toThrow('DynamoDB error');
    });
  });

  // -----------------------------------------------------------------------
  // customer.subscription.created
  // -----------------------------------------------------------------------
  describe('customer.subscription.created', () => {
    it('updates the billing record named by subscription.metadata', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toStrictEqual({
        TableName: TABLE_NAME,
        Key: ORG_KEY,
        UpdateExpression:
          'SET subscriptionId = :subId, subscriptionStatus = :status, currentPeriodEnd = :periodEnd, currentPeriodStart = :periodStart, updatedAt = :now, orgId = if_not_exists(orgId, :orgId) REMOVE gracePeriodEndsAt, canceledAt',
        ExpressionAttributeValues: {
          ':subId': { S: MOCK_SUBSCRIPTION_ID },
          ':status': { S: 'active' },
          ':periodStart': { S: new Date(1600000000 * 1000).toISOString() },
          ':periodEnd': { S: new Date(1700000000 * 1000).toISOString() },
          ':now': { S: expect.any(String) },
          ':orgId': { S: MOCK_ORG_ID },
          ':manual': { S: SubscriptionStatus.Manual },
        },
        ConditionExpression:
          'attribute_exists(pk) AND (((attribute_not_exists(canceledAt) OR subscriptionId <> :subId) AND (attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :manual)) AND attribute_not_exists(deletedAt))',
      });
    });

    it('falls back to customer metadata when subscription metadata empty', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription({ metadata: {} }));
      // A distinct org on the customer: the key the write lands on is what says
      // which metadata the handler read.
      setupCustomerRetrieve('fallback-user', 'fallback-org');

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          Key: {
            pk: { S: 'ORG#fallback-org' },
            sk: { S: 'SUBSCRIPTION' },
          },
        }),
      );
      expect(mockCustomersRetrieve).toHaveBeenCalledWith(MOCK_CUSTOMER_ID);
    });

    it('skips when customer is deleted (fallback path)', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription({ metadata: {} }));
      setupDeletedCustomerRetrieve();

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('skips when neither metadata source has userId', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription({ metadata: {} }));
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: {},
      });

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('handles string customer ID via getCustomerIdString', async () => {
      setupStripeEvent(
        'customer.subscription.created',
        mockSubscription({ customer: 'cus_string_id' }),
      );

      await deliver();
      // No error thrown, processed correctly
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    });

    it('handles Customer object instead of string', async () => {
      setupStripeEvent(
        'customer.subscription.created',
        mockSubscription({
          customer: { id: 'cus_obj_id', deleted: false },
        }),
      );

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    });

    it('handles DeletedCustomer object', async () => {
      setupStripeEvent(
        'customer.subscription.created',
        mockSubscription({
          metadata: {},
          customer: { id: 'cus_del_id', deleted: true },
        }),
      );
      setupDeletedCustomerRetrieve();

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('passes through non-active subscription status', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription({ status: 'past_due' }));

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':status': { S: 'past_due' },
          }),
        }),
      );
    });

    it('skips DDB update when Stripe status is incomplete (unmappable)', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.created', mockSubscription({ status: 'incomplete' }));

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(consoleSpy).toHaveBeenCalledWith(
        '[stripe-webhook] Unmappable Stripe status, skipping update',
        expect.objectContaining({ stripeStatus: 'incomplete' }),
      );
      consoleSpy.mockRestore();
    });

    it('maps incomplete_expired to canceled', async () => {
      setupStripeEvent(
        'customer.subscription.created',
        mockSubscription({ status: 'incomplete_expired' }),
      );

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':status': { S: SubscriptionStatus.Canceled },
          }),
        }),
      );
    });

    it('maps unpaid to past_due', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription({ status: 'unpaid' }));

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':status': { S: SubscriptionStatus.PastDue },
          }),
        }),
      );
    });

    it('falls back to customer lookup when userId is empty string', async () => {
      setupStripeEvent(
        'customer.subscription.created',
        mockSubscription({ metadata: { userId: '' } }),
      );
      setupCustomerRetrieve('fallback-user', 'fallback-org');

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledWith(MOCK_CUSTOMER_ID);
      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          Key: {
            pk: { S: 'ORG#fallback-org' },
            sk: { S: 'SUBSCRIPTION' },
          },
        }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // customer.subscription.updated
  // -----------------------------------------------------------------------
  describe('customer.subscription.updated', () => {
    it('processes same as created (UpdateItemCommand with correct key/values)', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription());

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toStrictEqual({
        TableName: TABLE_NAME,
        Key: ORG_KEY,
        UpdateExpression:
          'SET subscriptionId = :subId, subscriptionStatus = :status, currentPeriodEnd = :periodEnd, currentPeriodStart = :periodStart, updatedAt = :now, orgId = if_not_exists(orgId, :orgId) REMOVE gracePeriodEndsAt, canceledAt',
        ExpressionAttributeValues: {
          ':subId': { S: MOCK_SUBSCRIPTION_ID },
          ':status': { S: 'active' },
          ':periodStart': { S: new Date(1600000000 * 1000).toISOString() },
          ':periodEnd': { S: new Date(1700000000 * 1000).toISOString() },
          ':now': { S: expect.any(String) },
          ':orgId': { S: MOCK_ORG_ID },
          ':manual': { S: SubscriptionStatus.Manual },
        },
        ConditionExpression:
          'attribute_exists(pk) AND (((attribute_not_exists(canceledAt) OR subscriptionId <> :subId) AND (attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :manual)) AND attribute_not_exists(deletedAt))',
      });
    });

    it('writes the status Stripe holds now when the event carries an older one', async () => {
      // A late event from before the upgrade: Stripe has since ended the trial.
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'trialing' }));
      mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription({ status: 'active' }));

      await deliver();

      expect(updateInputs()).toMatchObject([
        { ExpressionAttributeValues: { ':status': { S: SubscriptionStatus.Active } } },
      ]);
    });

    it('moves the trial end to 7 days before Stripe’s trial_end when a trial is extended in Stripe', async () => {
      const stripeTrialEnd = Date.parse('2027-01-13T08:51:30Z') / 1000;
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', trial_end: stripeTrialEnd }),
      );

      await deliver();

      expect(updateInputs()).toMatchObject([
        {
          UpdateExpression: expect.stringContaining('trialEndsAt = :trialEndsAt'),
          ExpressionAttributeValues: {
            ':status': { S: SubscriptionStatus.Trialing },
            ':trialEndsAt': { S: '2027-01-06T08:51:30.000Z' },
          },
        },
      ]);
    });

    it('writes no trial end for a paying subscription that still carries the trial it converted from', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'active', trial_end: 1600000000 }),
      );

      await deliver();

      expect(updateInputs()).toMatchObject([
        { UpdateExpression: expect.not.stringContaining('trialEndsAt') },
      ]);
      expect(updateInputs()[0].ExpressionAttributeValues).not.toHaveProperty(':trialEndsAt');
    });

    it('leaves the row to the deletion when Stripe has already canceled the subscription', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'active' }));
      mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription({ status: 'canceled' }));
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await deliver();

      expect(updateInputs()).toStrictEqual([]);
      infoSpy.mockRestore();
    });

    it('sets currentPeriodEnd from subscription.items.data[0].current_period_end', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          items: { data: [{ current_period_end: 1800000000 }] },
        }),
      );

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':periodEnd': { S: new Date(1800000000 * 1000).toISOString() },
          }),
        }),
      );
    });

    it('handles empty items.data array (defaults to epoch 0)', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          items: { data: [] },
        }),
      );

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':periodEnd': { S: new Date(0).toISOString() },
          }),
        }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // customer.updated
  // -----------------------------------------------------------------------
  describe('customer.updated', () => {
    let consoleSpy: MockInstance | undefined;

    afterEach(() => {
      consoleSpy?.mockRestore();
      consoleSpy = undefined;
    });

    it('updates payment method in DynamoDB when default_payment_method is expanded object', async () => {
      setupStripeEvent('customer.updated', mockCustomerObject());

      await deliver();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toStrictEqual({
        TableName: TABLE_NAME,
        Key: ORG_KEY,
        UpdateExpression:
          'SET paymentMethodId = :pmId, paymentMethodLast4 = :last4, paymentMethodBrand = :brand, paymentMethodExpMonth = :expMonth, paymentMethodExpYear = :expYear, updatedAt = :now',
        ExpressionAttributeValues: {
          ':pmId': { S: MOCK_PM_ID },
          ':last4': { S: MOCK_PM_LAST4 },
          ':brand': { S: MOCK_PM_BRAND },
          ':expMonth': { N: String(MOCK_PM_EXP_MONTH) },
          ':expYear': { N: String(MOCK_PM_EXP_YEAR) },
          ':now': { S: expect.any(String) },
        },
        ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(deletedAt))',
      });
    });

    it('swallows a missing billing row, with a metric so it is not silent', async () => {
      // The event carries a card's last four and expiry. A throw would buy
      // retries and a DLQ entry to redeliver that; post-verify
      // the state is near-impossible and the metric is how anyone learns of it.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setupStripeEvent('customer.updated', mockCustomerObject());
      const noRow = new Error('The conditional request failed');
      (noRow as { name: string }).name = 'ConditionalCheckFailedException';
      ddbMock.on(UpdateItemCommand).rejects(noRow);

      await deliver();

      expect(
        reportMetricMock.mock.calls.some(
          ([event]) => (event as { BillingRowMissing?: number }).BillingRowMissing === 1,
        ),
      ).toBe(true);
      errorSpy.mockRestore();
    });

    it('fetches payment method via paymentMethods.retrieve when default_payment_method is a string ID', async () => {
      setupStripeEvent(
        'customer.updated',
        mockCustomerObject({
          invoice_settings: { default_payment_method: MOCK_PM_ID },
        }),
      );
      setupPaymentMethodsRetrieve();

      await deliver();

      expect(mockPaymentMethodsRetrieve).toHaveBeenCalledWith(MOCK_PM_ID);
      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].args[0].input).toEqual(
        expect.objectContaining({
          ExpressionAttributeValues: expect.objectContaining({
            ':last4': { S: MOCK_PM_LAST4 },
          }),
        }),
      );
    });

    it('acknowledges a customer no source can resolve to an org', async () => {
      // The rows carrying no orgId were dispositioned by name before the
      // re-key, so no retry converges on an answer: retrying would spend every
      // delivery and park the event in the DLQ.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setupStripeEvent(
        'customer.updated',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID } }),
      );

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('resolves to no org'),
        expect.objectContaining({ customerId: MOCK_CUSTOMER_ID, userId: MOCK_USER_ID }),
      );
      errorSpy.mockRestore();
    });

    it('throws when customer has no userId in metadata', async () => {
      setupStripeEvent('customer.updated', mockCustomerObject({ metadata: {} }));

      await expect(deliver()).rejects.toThrow('No userId in metadata');
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('skips update when default_payment_method is null', async () => {
      setupStripeEvent(
        'customer.updated',
        mockCustomerObject({
          invoice_settings: { default_payment_method: null },
        }),
      );

      await deliver();

      // This handler path should not perform any DynamoDB updates or deletes.
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('skips update for trial-creation customer.updated event (currency null → usd, no default_payment_method)', async () => {
      const TRIAL_USER_ID = '2bfd6596-4ccb-47a8-b508-bf64fdb44d4e';
      const TRIAL_ORG_ID = '7d352bd8-ed9e-4f2a-8ec3-6ba7ae356525';
      const TRIAL_CUSTOMER_ID = 'cus_UN4LxyuGMbKzKz';
      const TRIAL_EVENT_ID = 'evt_1TOKCkAQEKri8lBk4HwPEKWK';

      consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      currentEvent = {
        id: TRIAL_EVENT_ID,
        type: 'customer.updated',
        data: {
          object: {
            id: TRIAL_CUSTOMER_ID,
            object: 'customer',
            currency: 'usd',
            invoice_settings: {
              default_payment_method: null,
              custom_fields: null,
              footer: null,
              rendering_options: null,
            },
            metadata: {
              userId: TRIAL_USER_ID,
              orgId: TRIAL_ORG_ID,
            },
          },
          previous_attributes: { currency: null },
        },
      };

      await deliver();

      // This handler path should not perform any DynamoDB updates or deletes.
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('customer.updated without default_payment_method'),
        expect.objectContaining({ customerId: TRIAL_CUSTOMER_ID, userId: TRIAL_USER_ID }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // customer.subscription.deleted
  // -----------------------------------------------------------------------
  describe('a subscription the account has already replaced', () => {
    function supersededEmissions(): MetricEvent[] {
      return reportMetricMock.mock.calls
        .map(([event]) => event)
        .filter((e) => (e as { SupersededBillingEvent?: unknown }).SupersededBillingEvent === 1);
    }

    it('does not put a paying tenant into grace on a late cancellation', async () => {
      // Stripe retries out of order: a cancellation for the trial subscription
      // an upgrade replaced can arrive after the replacement is live.
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      setupStoredIdentity({ subscriptionId: 'sub_the_live_one' });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(supersededEmissions()).toHaveLength(1);
    });

    it('grants the grace period when the event names the subscription on the row', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      setupStoredIdentity({ subscriptionId: MOCK_SUBSCRIPTION_ID });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues![':status']).toEqual({
        S: SubscriptionStatus.GracePeriod,
      });
      expect(supersededEmissions()).toHaveLength(0);
    });

    it('still applies an update arriving under a new subscription id', async () => {
      // Across subscription ids the upsert keeps last-writer-wins: an upgrade
      // legitimately arrives under an id the row has never seen, and refusing it
      // as superseded would leave the account on the plan it just left.
      setupStripeEvent('customer.subscription.updated', mockSubscription());
      setupCustomerRetrieve();
      setupStoredIdentity({ subscriptionId: 'sub_the_previous_one' });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues![':subId']).toEqual({
        S: MOCK_SUBSCRIPTION_ID,
      });
      expect(supersededEmissions()).toHaveLength(0);
    });
  });

  // An org billed by hand still has the Stripe customer and trial subscription
  // it signed up with, and their events keep arriving.
  describe('an org billed manually', () => {
    it.each(['customer.subscription.created', 'customer.subscription.updated'])(
      'refuses to overwrite the manual status on %s',
      async (type) => {
        setupStripeEvent(type, mockSubscription());

        await deliver();

        expect(updateInputs()[0]).toMatchObject({
          ConditionExpression: expect.stringContaining(
            '(attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :manual)',
          ),
          ExpressionAttributeValues: expect.objectContaining({
            ':manual': { S: SubscriptionStatus.Manual },
          }),
        });
      },
    );

    it('neither starts a grace period nor write-locks the tenant when its old subscription is deleted', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Manual });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      expect(warn).toHaveBeenCalledWith(
        '[stripe-webhook] Skipping a cancellation for an org billed manually',
        expect.anything(),
      );
      warn.mockRestore();
    });

    it('alerts and does not lock the account when a contract subscription is deleted', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            billing_mode: 'contract',
          },
        }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Active });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_canceled',
          eventType: 'customer.subscription.deleted',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('alerts when the customer is marked as a contract and the subscription is not', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_canceled',
          customerId: MOCK_CUSTOMER_ID,
        }),
      );
      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('alerts and does not tear down when a tagged subscription ends and the row names another id', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          id: 'sub_contract',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );
      setupCustomerRetrieve();
      setupStoredIdentity({ subscriptionId: 'sub_trial' });
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Trialing,
        subscriptionId: 'sub_trial',
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_canceled',
          subscriptionId: 'sub_contract',
        }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('alerts and does not tear down when the customer is tagged and the row names another subscription', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          id: 'sub_contract',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
        }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      setupStoredIdentity({ subscriptionId: 'sub_trial' });
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Active,
        subscriptionId: 'sub_trial',
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_canceled',
          subscriptionId: 'sub_contract',
        }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('alerts and does not tear down a tagged subscription after the customer is already deleted', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          id: 'sub_contract',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );
      setupDeletedCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Trialing,
        subscriptionId: 'sub_trial',
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_canceled',
          subscriptionId: 'sub_contract',
        }),
      );
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it.each(['active', 'past_due', 'unpaid', 'trialing', 'paused', 'incomplete'] as const)(
      'does not alert or tear down when a leftover trial ends beside a %s contract subscription',
      async (status) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setupStripeEvent(
          'customer.subscription.deleted',
          mockSubscription({
            id: 'sub_trial',
            status: 'canceled',
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
          }),
        );
        mockCustomersRetrieve.mockResolvedValue({
          id: MOCK_CUSTOMER_ID,
          deleted: false,
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        });
        setupStoredGraceState({
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
          subscriptionId: 'sub_trial',
        });
        mockSubscriptionsList.mockResolvedValue({
          data: [
            {
              id: 'sub_contract',
              status,
              metadata: { billing_mode: 'contract' },
            },
          ],
        });

        await deliver();

        expect(warn).not.toHaveBeenCalledWith(
          '[contract-billing] alert',
          expect.objectContaining({ kind: 'subscription_canceled' }),
        );
        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
        expect(mockStartDeletion).not.toHaveBeenCalled();
        warn.mockRestore();
      },
    );

    it('does not tear down a leftover when the contract subscription is on the next page', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          id: 'sub_trial',
          status: 'canceled',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
        }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: 'contract',
        subscriptionId: 'sub_trial',
      });
      mockSubscriptionsList
        .mockResolvedValueOnce({
          data: [{ id: 'sub_old', status: 'canceled', metadata: {} }],
          has_more: true,
        })
        .mockResolvedValueOnce({
          data: [{ id: 'sub_contract', status: 'paused', metadata: { billing_mode: 'contract' } }],
          has_more: false,
        });

      await deliver();

      expect(mockSubscriptionsList).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ starting_after: 'sub_old' }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'subscription_canceled' }),
      );
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('alerts when the only other tagged subscription is already canceled', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          id: 'sub_trial',
          status: 'canceled',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
        }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: 'contract',
        subscriptionId: 'sub_trial',
      });
      mockSubscriptionsList.mockResolvedValue({
        data: [
          {
            id: 'sub_old',
            status: 'canceled',
            metadata: { billing_mode: 'contract' },
          },
        ],
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'subscription_canceled', subscriptionId: 'sub_trial' }),
      );
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it.each(['active', 'past_due', 'unpaid'] as const)(
      'does not start grace when a leftover ends beside a %s tagged contract subscription',
      async (status) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setupStripeEvent(
          'customer.subscription.deleted',
          mockSubscription({
            id: 'sub_trial',
            status: 'canceled',
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
          }),
        );
        setupCustomerRetrieve();
        setupStoredGraceState({
          subscriptionStatus: SubscriptionStatus.Active,
          subscriptionId: 'sub_trial',
        });
        mockSubscriptionsList.mockResolvedValue({
          data: [
            {
              id: 'sub_contract',
              status,
              metadata: { billing_mode: 'contract' },
            },
          ],
        });

        await deliver();

        expect(warn).not.toHaveBeenCalledWith(
          '[contract-billing] alert',
          expect.objectContaining({ kind: 'subscription_canceled' }),
        );
        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
        expect(mockStartDeletion).not.toHaveBeenCalled();
        warn.mockRestore();
      },
    );

    it('alerts from the billing row mark when Stripe metadata does not say contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: 'contract',
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'subscription_canceled', orgId: MOCK_ORG_ID }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      warn.mockRestore();
    });

    it.each(['past_due', 'unpaid'])(
      'alerts and does not write when a contract subscription is %s',
      async (status) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setupStripeEvent(
          'customer.subscription.updated',
          mockSubscription({
            status,
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
          }),
        );

        await deliver();

        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
        expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          '[contract-billing] alert',
          expect.objectContaining({
            kind: 'subscription_past_due',
            eventType: 'customer.subscription.updated',
            stripeStatus: status,
            orgId: MOCK_ORG_ID,
            subscriptionId: MOCK_SUBSCRIPTION_ID,
          }),
        );
        warn.mockRestore();
      },
    );

    it.each([
      ['cancel_at_period_end', { cancel_at_period_end: true }],
      ['cancel_at', { cancel_at: 1_800_000_000 }],
    ] as const)(
      'alerts and does not write when an active contract has %s set',
      async (_case, schedule) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setupStripeEvent(
          'customer.subscription.updated',
          mockSubscription({
            status: 'active',
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
            ...schedule,
          }),
        );

        await deliver();

        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
        expect(warn).toHaveBeenCalledWith(
          '[contract-billing] alert',
          expect.objectContaining({
            kind: 'cancel_scheduled',
            eventType: 'customer.subscription.updated',
            subscriptionId: MOCK_SUBSCRIPTION_ID,
            orgId: MOCK_ORG_ID,
          }),
        );
        warn.mockRestore();
      },
    );

    it('does not alert when cancel_at is the approved stop', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cancelAt = 1_800_000_000;
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'active',
          cancel_at: cancelAt,
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            billing_mode: 'contract',
            filone_approved_stop: String(cancelAt),
          },
        }),
      );

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      warn.mockRestore();
    });

    it('does not alert or tear down when a deleted contract has the approved stop', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cancelAt = 1_800_000_000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          status: 'canceled',
          cancel_at: cancelAt,
          ended_at: cancelAt + 60,
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            billing_mode: 'contract',
            filone_approved_stop: String(cancelAt),
          },
        }),
      );

      await deliver();

      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'subscription_canceled' }),
      );
      warn.mockRestore();
    });

    it('alerts a deletion whose actual end is not the approved stop', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cancelAt = 1_800_000_000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          status: 'canceled',
          cancel_at: cancelAt,
          ended_at: cancelAt + 3600,
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            billing_mode: 'contract',
            filone_approved_stop: String(cancelAt),
          },
        }),
      );

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'subscription_canceled', orgId: MOCK_ORG_ID }),
      );
      warn.mockRestore();
    });

    it('alerts a scheduled cancel when the stop marker does not match cancel_at', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'active',
          cancel_at: 1_800_000_000,
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            billing_mode: 'contract',
            filone_approved_stop: '1',
          },
        }),
      );

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled', orgId: MOCK_ORG_ID }),
      );
      warn.mockRestore();
    });

    it('alerts a scheduled cancel when a customer tag identifies a subscription that is not active', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'cancel_scheduled',
          eventType: 'customer.subscription.updated',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('alerts a scheduled cancel when the billing row is marked contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
        }),
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'cancel_scheduled',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('does not alert a scheduled cancel for a leftover trial beside a tagged contract subscription', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      mockSubscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_contract', status: 'past_due', metadata: { billing_mode: 'contract' } }],
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
        }),
      });

      await deliver();

      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      warn.mockRestore();
    });

    it('does not alert a scheduled cancel for a contract row when a tagged sibling is the contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      mockSubscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_contract', status: 'active', metadata: { billing_mode: 'contract' } }],
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: 'contract',
        }),
      });

      await deliver();

      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      warn.mockRestore();
    });

    it('does not alert a scheduled cancel for an unmarked leftover trial', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', cancel_at_period_end: true }),
      );
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      warn.mockRestore();
    });

    it('does not alert a scheduled cancel when another contract subscription is the active one', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'active', cancel_at_period_end: true }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      mockSubscriptionsList.mockResolvedValue({
        data: [{ id: 'sub_contract', status: 'active', metadata: { billing_mode: 'contract' } }],
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      warn.mockRestore();
    });

    it('alerts a scheduled cancel when the subscription is the customer’s active contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'active', cancel_at_period_end: true }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'cancel_scheduled',
          eventType: 'customer.subscription.updated',
          orgId: MOCK_ORG_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
        }),
      );
      warn.mockRestore();
    });

    it('writes active when a tagged contract subscription pays a past_due row that was never converted', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'active',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.PastDue,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
        }),
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: 'active' },
        ':subId': { S: MOCK_SUBSCRIPTION_ID },
      });
    });

    it.each([
      ['on the subscription', { billing_mode: 'contract' }],
      ['only on the customer', {}],
    ])(
      'writes active when a past_due row is paid and cancel_at is set with the contract tag %s',
      async (_where, subscriptionMetadata) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        setupStripeEvent(
          'customer.subscription.updated',
          mockSubscription({
            status: 'active',
            cancel_at: 1_800_000_000,
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, ...subscriptionMetadata },
          }),
        );
        mockCustomersRetrieve.mockResolvedValue({
          id: MOCK_CUSTOMER_ID,
          deleted: false,
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        });
        ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
          Item: marshall({
            subscriptionStatus: SubscriptionStatus.PastDue,
            stripeCustomerId: MOCK_CUSTOMER_ID,
            subscriptionId: MOCK_SUBSCRIPTION_ID,
          }),
        });

        await deliver();

        expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
          ':status': { S: 'active' },
          ':subId': { S: MOCK_SUBSCRIPTION_ID },
        });
        const cancelAlerts = warn.mock.calls.filter(
          ([message, alert]) =>
            message === '[contract-billing] alert' &&
            (alert as { kind?: string }).kind === 'cancel_scheduled',
        );
        expect(cancelAlerts).toHaveLength(1);
        expect(cancelAlerts[0]?.[1]).toMatchObject({
          kind: 'cancel_scheduled',
          orgId: MOCK_ORG_ID,
          customerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          stripeStatus: 'active',
        });
        warn.mockRestore();
      },
    );

    it('writes active when a self-serve past_due row is paid and cancel_at is set', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'active', cancel_at: 1_800_000_000 }),
      );
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.PastDue,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
        }),
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: 'active' },
        ':subId': { S: MOCK_SUBSCRIPTION_ID },
      });
      expect(warn).not.toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ kind: 'cancel_scheduled' }),
      );
      warn.mockRestore();
    });

    it.each([
      ['on the subscription', { billing_mode: 'contract' }],
      ['only on the customer', {}],
    ])(
      'does not recover a past_due row from a different subscription with the contract tag %s',
      async (_where, subscriptionMetadata) => {
        setupStripeEvent(
          'customer.subscription.updated',
          mockSubscription({
            status: 'active',
            cancel_at: 1_800_000_000,
            metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, ...subscriptionMetadata },
          }),
        );
        mockCustomersRetrieve.mockResolvedValue({
          id: MOCK_CUSTOMER_ID,
          deleted: false,
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        });
        ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
          Item: marshall({
            subscriptionStatus: SubscriptionStatus.PastDue,
            stripeCustomerId: MOCK_CUSTOMER_ID,
            subscriptionId: 'sub_other',
          }),
        });

        await deliver();

        expect(updateInputs()).toStrictEqual([]);
      },
    );

    it('alerts and does not repoint a past_due row when a different tagged subscription becomes active', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'active',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.PastDue,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: 'sub_row',
        }),
      });

      await deliver();

      expect(updateInputs()).toStrictEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'replacement_subscription',
          orgId: MOCK_ORG_ID,
          customerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          storedSubscriptionId: 'sub_row',
        }),
      );
      warn.mockRestore();
    });

    it('moves a held trial end later so a customer-tagged contract does not expire early', async () => {
      const stripeTrialEnd = Date.parse('2027-01-13T08:51:30Z') / 1000;
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', trial_end: stripeTrialEnd }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Trialing,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          trialEndsAt: '2026-01-01T00:00:00.000Z',
        }),
      });

      await deliver();

      expect(updateInputs()).toMatchObject([
        {
          UpdateExpression: 'SET trialEndsAt = :trialEndsAt, updatedAt = :now',
          ExpressionAttributeValues: {
            ':trialEndsAt': { S: '2027-01-06T08:51:30.000Z' },
            ':subId': { S: MOCK_SUBSCRIPTION_ID },
            ':trialing': { S: SubscriptionStatus.Trialing },
          },
          ConditionExpression: expect.stringContaining(
            'attribute_not_exists(trialEndsAt) OR trialEndsAt < :trialEndsAt',
          ),
        },
      ]);
    });

    it('does not move a held trial end earlier', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'trialing',
          trial_end: Date.parse('2026-02-01T00:00:00Z') / 1000,
        }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Trialing,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          trialEndsAt: '2027-06-01T00:00:00.000Z',
        }),
      });

      await deliver();

      expect(updateInputs()).toStrictEqual([]);
    });

    it('extends a held trial from the customer org when a tagged subscription names none', async () => {
      const stripeTrialEnd = Date.parse('2027-01-13T08:51:30Z') / 1000;
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'trialing',
          trial_end: stripeTrialEnd,
          metadata: { billing_mode: 'contract' },
        }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { orgId: MOCK_ORG_ID },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Trialing,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          trialEndsAt: '2026-01-01T00:00:00.000Z',
        }),
      });

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledWith(MOCK_CUSTOMER_ID);
      expect(updateInputs()).toMatchObject([
        {
          Key: ORG_KEY,
          ExpressionAttributeValues: {
            ':trialEndsAt': { S: '2027-01-06T08:51:30.000Z' },
          },
        },
      ]);
    });

    it('leaves the held trial date when a concurrent delivery already moved it forward', async () => {
      const stripeTrialEnd = Date.parse('2027-01-13T08:51:30Z') / 1000;
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'trialing', trial_end: stripeTrialEnd }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Trialing,
          stripeCustomerId: MOCK_CUSTOMER_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          trialEndsAt: '2026-01-01T00:00:00.000Z',
        }),
      });
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'later', $metadata: {} }));

      await expect(deliver()).resolves.toBeUndefined();
      expect(updateInputs()[0]?.ConditionExpression).toEqual(
        expect.stringContaining('trialEndsAt < :trialEndsAt'),
      );
    });

    it('does not write a trialing update when the customer is a contract and the row is still self-serve', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'trialing' }));
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledTimes(1);
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('writes a trialing update and reads the customer once when the customer is not a contract', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'trialing' }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Trialing }),
      });

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledTimes(1);
      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: 'trialing' },
      });
    });

    it('does not write a subscription that belongs to another customer', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'active' }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({
          subscriptionStatus: SubscriptionStatus.Active,
          stripeCustomerId: 'cus_other',
        }),
      });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockCustomersRetrieve).not.toHaveBeenCalled();
    });

    it('does not retrieve the customer when a tagged customer’s self-serve row stays active', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'active' }));
      // Active, with no cancel date, does not reduce access, so the tag is not read.
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(mockCustomersRetrieve).not.toHaveBeenCalled();
      expect(mockSubscriptionsList).not.toHaveBeenCalled();
      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: 'active' },
        ':subId': { S: MOCK_SUBSCRIPTION_ID },
      });
    });

    it('holds and alerts a scheduled cancel when a self-serve row’s customer is a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'active', cancel_at_period_end: true }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'cancel_scheduled',
          stripeStatus: 'active',
          orgId: MOCK_ORG_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
        }),
      );
      warn.mockRestore();
    });

    it('holds and alerts a past_due update when a self-serve row’s customer is a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'past_due' }));
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_past_due',
          stripeStatus: 'past_due',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('writes a past_due update and reads the customer once when the customer is not a contract', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'past_due' }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledTimes(1);
      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: 'past_due' },
        ':subId': { S: MOCK_SUBSCRIPTION_ID },
      });
    });

    it('retries and does not write when the contract-customer lookup fails', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'past_due' }));
      mockCustomersRetrieve.mockRejectedValue(new Error('stripe down'));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await expect(deliver()).rejects.toThrow('stripe down');
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('holds a past_due update when the subscription names no org and the customer is a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ status: 'past_due', metadata: { userId: MOCK_USER_ID } }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });

      await deliver();

      expect(mockCustomersRetrieve).toHaveBeenCalledTimes(1);
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_past_due',
          stripeStatus: 'past_due',
          orgId: MOCK_ORG_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
        }),
      );
      warn.mockRestore();
    });

    it('does not write when the contract tag is only on the customer', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'active' }));
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      // The row is manual, so the update reads the customer before it writes.
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      warn.mockRestore();
    });

    it('alerts and does not write when a customer-tagged contract subscription is past_due', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'past_due' }));
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
      });
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_past_due',
          stripeStatus: 'past_due',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('leaves an active contract subscription unchanged and does not alert', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({
          status: 'active',
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      warn.mockRestore();
    });

    it('alerts when a past_due update is refused because the row is manual', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'unpaid' }));
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Manual }),
      });

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'subscription_past_due',
          stripeStatus: 'unpaid',
          orgId: MOCK_ORG_ID,
        }),
      );
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not alert when a refused past_due update is not a manual row', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription({ status: 'past_due' }));
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'canceled', $metadata: {} }));
      ddbMock.on(GetItemCommand, { ProjectionExpression: CONTRACT_MARK_PROJECTION }).resolves({
        Item: marshall({ subscriptionStatus: SubscriptionStatus.Active }),
      });

      await deliver();

      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      warn.mockRestore();
    });

    it('refuses the grace period write if the org turns manual after the status was read', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      await deliver();

      expect(updateInputs()[0]).toMatchObject({
        ConditionExpression: expect.stringContaining(
          '(attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :manual)',
        ),
        ExpressionAttributeValues: expect.objectContaining({
          ':manual': { S: SubscriptionStatus.Manual },
        }),
      });
    });

    it('does not write-lock the tenant when the row refuses the grace period', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'manual', $metadata: {} }));

      await deliver();

      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
    });
  });

  describe('a late update for the subscription Stripe ended', () => {
    it('acknowledges the event when the row refuses it', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('customer.subscription.updated', mockSubscription());
      // The row carries canceledAt and names this subscription, so DynamoDB
      // refuses the conditional write.
      ddbMock
        .on(UpdateItemCommand)
        .rejects(new ConditionalCheckFailedException({ message: 'ended', $metadata: {} }));

      await expect(deliver()).resolves.toBeUndefined();
      warnSpy.mockRestore();
    });
  });

  describe('customer.subscription.deleted', () => {
    it('sets GracePeriod status with 30-day grace window', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      const before = Date.now();
      await deliver();
      const after = Date.now();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);

      const input = updateCalls[0].args[0].input;
      expect(input).toStrictEqual({
        TableName: TABLE_NAME,
        Key: ORG_KEY,
        UpdateExpression:
          'SET subscriptionStatus = :status, subscriptionId = if_not_exists(subscriptionId, :subId), canceledAt = :canceledAt, gracePeriodEndsAt = :grace, updatedAt = :now, orgId = if_not_exists(orgId, :orgId)',
        ExpressionAttributeValues: {
          ':status': { S: SubscriptionStatus.GracePeriod },
          ':subId': { S: MOCK_SUBSCRIPTION_ID },
          ':canceledAt': { S: expect.any(String) },
          ':now': { S: expect.any(String) },
          ':grace': { S: expect.any(String) },
          ':orgId': { S: MOCK_ORG_ID },
          ':manual': { S: SubscriptionStatus.Manual },
        },
        ConditionExpression:
          'attribute_exists(pk) AND ((attribute_not_exists(subscriptionStatus) OR subscriptionStatus <> :manual) AND attribute_not_exists(deletedAt))',
      });

      const graceDate = new Date(input.ExpressionAttributeValues![':grace'].S!).getTime();
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      expect(graceDate).toBeGreaterThanOrEqual(before + thirtyDays - 5000);
      expect(graceDate).toBeLessThanOrEqual(after + thirtyDays + 5000);
      expect(mockCustomersRetrieve).toHaveBeenCalledWith(MOCK_CUSTOMER_ID);
    });

    it('dates the cancellation and grace deadline from when Stripe ended the subscription', async () => {
      // A redelivered event then writes the same deadline instead of pushing it
      // out by the time the event spent in the queue.
      const endedAt = Date.UTC(2026, 9, 1) / 1000;
      setupStripeEvent('customer.subscription.deleted', mockSubscription({ ended_at: endedAt }));
      setupCustomerRetrieve();

      await deliver();

      const values =
        ddbMock.commandCalls(UpdateItemCommand)[0].args[0].input.ExpressionAttributeValues!;
      expect(values).toMatchObject({
        ':canceledAt': { S: '2026-10-01T00:00:00.000Z' },
        ':grace': { S: '2026-10-31T00:00:00.000Z' },
      });
    });

    it('records the ended subscription id on a row that names none', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription({ id: 'sub_any' }));
      setupCustomerRetrieve();

      await deliver();

      const input = ddbMock.commandCalls(UpdateItemCommand)[0].args[0].input;
      expect(input).toMatchObject({
        UpdateExpression: expect.stringContaining(
          'subscriptionId = if_not_exists(subscriptionId, :subId)',
        ),
        ExpressionAttributeValues: { ':subId': { S: 'sub_any' } },
      });
    });

    it('sets GracePeriod status with 7-day grace window for trialing subscriptions', async () => {
      const futureTrialEnd = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ trial_end: futureTrialEnd }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Trialing });

      const before = Date.now();
      await deliver();
      const after = Date.now();

      const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
      expect(updateCalls).toHaveLength(1);

      const input = updateCalls[0].args[0].input;
      const graceDate = new Date(input.ExpressionAttributeValues![':grace'].S!).getTime();
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      expect(graceDate).toBeGreaterThanOrEqual(before + sevenDays - 5000);
      expect(graceDate).toBeLessThanOrEqual(after + sevenDays + 5000);
    });

    // The row's status when the event is handled says whether the org was
    // paying. Stripe's is always `canceled` here, and trial_end survives an
    // upgrade, so neither can.
    it('gives 7 days when Stripe ends a trialing subscription at trial expiry', async () => {
      const endedAt = Date.UTC(2026, 9, 1) / 1000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ trial_end: endedAt, ended_at: endedAt }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Trialing });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':canceledAt': { S: '2026-10-01T00:00:00.000Z' },
        ':grace': { S: '2026-10-08T00:00:00.000Z' },
      });
    });

    it('gives 7 days when the row is in the grace period its expired trial started', async () => {
      // The console moves an expired trial into grace before Stripe ends it;
      // only a cancellation sets canceledAt.
      const endedAt = Date.UTC(2026, 9, 1) / 1000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ trial_end: endedAt, ended_at: endedAt }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: '2026-10-08T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':canceledAt': { S: '2026-10-01T00:00:00.000Z' },
        ':grace': { S: '2026-10-08T00:00:00.000Z' },
      });
    });

    it('keeps the deadline of the grace period an expired trial started when Stripe ends the trial at it', async () => {
      // Stripe's trial runs through the grace period that follows ours and
      // cancels at its end, so the deletion arrives when the deadline is due.
      const endedAt = Date.UTC(2026, 9, 8) / 1000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ trial_end: endedAt, ended_at: endedAt }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: '2026-10-08T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':canceledAt': { S: '2026-10-08T00:00:00.000Z' },
        ':grace': { S: '2026-10-08T00:00:00.000Z' },
      });
    });

    it('ends the grace period 7 days after the trial when the row never moved into grace', async () => {
      // Nobody used the console between the trial's end and Stripe's, so the
      // row still reads `trialing` when Stripe cancels at the grace deadline.
      const endedAt = Date.UTC(2026, 9, 8) / 1000;
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ trial_end: endedAt, ended_at: endedAt }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt: '2026-10-01T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':canceledAt': { S: '2026-10-08T00:00:00.000Z' },
        ':grace': { S: '2026-10-08T00:00:00.000Z' },
      });
    });

    it('ends the grace period 7 days after the cancel when a trial is canceled before it ends', async () => {
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ ended_at: Date.UTC(2026, 8, 5) / 1000 }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Trialing,
        trialEndsAt: '2026-10-01T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':grace': { S: '2026-09-12T00:00:00.000Z' },
      });
    });

    it('gives 30 days to a row that converted from a trial and still carries its trial end', async () => {
      // A trial Stripe converted with a card on file arrives as `active` by
      // webhook, which leaves trialEndsAt on the row.
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ ended_at: Date.UTC(2026, 9, 1) / 1000 }),
      );
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Active,
        trialEndsAt: '2026-08-01T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':grace': { S: '2026-10-31T00:00:00.000Z' },
      });
    });

    it.each([SubscriptionStatus.Active, SubscriptionStatus.PastDue])(
      'gives 30 days when the row is %s',
      async (subscriptionStatus) => {
        // Upgrade ends the trial with trial_end: 'now', and Stripe keeps it.
        const endedAt = Date.UTC(2026, 9, 1) / 1000;
        setupStripeEvent(
          'customer.subscription.deleted',
          mockSubscription({ trial_end: Date.UTC(2026, 8, 1) / 1000, ended_at: endedAt }),
        );
        setupCustomerRetrieve();
        setupStoredGraceState({ subscriptionStatus });

        await deliver();

        expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
          ':canceledAt': { S: '2026-10-01T00:00:00.000Z' },
          ':grace': { S: '2026-10-31T00:00:00.000Z' },
        });
      },
    );

    it.each([
      ['a paid', '2026-10-31T00:00:00.000Z'],
      ['a trial', '2026-10-08T00:00:00.000Z'],
    ])(
      'keeps the stored deadline when %s cancellation is redelivered',
      async (_kind, storedDeadline) => {
        // The first delivery already moved the row into grace, so its status no
        // longer says what the org was paying for.
        setupStripeEvent(
          'customer.subscription.deleted',
          mockSubscription({ ended_at: Date.UTC(2026, 9, 1) / 1000 }),
        );
        setupCustomerRetrieve();
        setupStoredGraceState({
          subscriptionStatus: SubscriptionStatus.GracePeriod,
          canceledAt: '2026-10-01T00:00:00.000Z',
          gracePeriodEndsAt: storedDeadline,
        });

        await deliver();

        expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
          ':canceledAt': { S: '2026-10-01T00:00:00.000Z' },
          ':grace': { S: storedDeadline },
        });
      },
    );

    it('reads the status it sizes the grace period from consistently', async () => {
      // An upgrade written a moment earlier must be what the cancellation
      // sees; a stale `trialing` would cut a paying org to 7 days.
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      await deliver();

      const graceRead = ddbMock
        .commandCalls(GetItemCommand)
        .find((c) => c.args[0].input.ProjectionExpression === GRACE_STATE_PROJECTION);
      expect(graceRead?.args[0].input.ConsistentRead).toBe(true);
    });

    it('keeps the row canceled when the enforcer has already ended its grace period', async () => {
      // The enforcer cancels the subscription in Stripe when grace runs out, so
      // this event follows every ended grace period. The row it finds is
      // `canceled` with the grace deadline still on it.
      const endedAt = Date.UTC(2026, 9, 8) / 1000;
      setupStripeEvent('customer.subscription.deleted', mockSubscription({ ended_at: endedAt }));
      setupCustomerRetrieve();
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Canceled,
        gracePeriodEndsAt: '2026-10-08T00:00:00.000Z',
      });

      await deliver();

      expect(updateInputs()).toStrictEqual([]);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
    });

    it('starts a grace period for a row a webhook marked canceled', async () => {
      // A `canceled` row with no deadline never had a grace period; a webhook
      // wrote the status and removed the grace fields.
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Canceled });

      await deliver();

      expect(updateInputs()[0].ExpressionAttributeValues).toMatchObject({
        ':status': { S: SubscriptionStatus.GracePeriod },
      });
    });

    it('falls back to the subscription’s own org when the customer names none', async () => {
      // The subscription's metadata is the more specific answer, and resolving
      // only from the customer defined a cohort of accounts whose cancellation
      // quietly wrote nothing.
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieveWithoutOrg();

      await deliver();

      expect(updatedKeys()).toEqual([ORG_KEY]);
    });

    it('fails the delivery when neither object names an org', async () => {
      // The org id is both the row's address and the tenant's name, so nothing
      // can be written or locked. The delivery fails, so it is retried and
      // then parked in the DLQ, where it can be redriven once the metadata is
      // repaired.
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ metadata: { userId: MOCK_USER_ID } }),
      );
      setupCustomerRetrieveWithoutOrg();

      await expect(deliver()).rejects.toThrow(MissingOrgIdError);

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
    });

    describe('when the customer is already deleted', () => {
      // The fallback for a customer.deleted event that was never delivered.
      it('starts the deletion instead of granting a grace period', async () => {
        setupStripeEvent('customer.subscription.deleted', mockSubscription());
        setupDeletedCustomerRetrieve();

        await deliver();

        expect(mockStartDeletion).toHaveBeenCalledWith(
          expect.objectContaining({ userId: MOCK_USER_ID, caller: 'subscription.deleted' }),
        );
        expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      });

      it('emits a DunningEscalation metric with reason customer_deleted', async () => {
        setupStripeEvent('customer.subscription.deleted', mockSubscription());
        setupDeletedCustomerRetrieve();

        await deliver();

        const emissions = dunningEmissions();
        expect(
          emissions.some(
            (e) =>
              (e as { stage?: string }).stage === 'canceled' &&
              (e as { reason?: string }).reason === 'customer_deleted',
          ),
        ).toBe(true);
      });

      // Nothing can be resolved without it, and retrying an event that will
      // never succeed only parks it in the DLQ.
      it('acknowledges when the subscription has no metadata.userId', async () => {
        setupStripeEvent('customer.subscription.deleted', mockSubscription({ metadata: {} }));
        setupDeletedCustomerRetrieve();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await deliver();

          expect(mockStartDeletion).not.toHaveBeenCalled();
          expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
        } finally {
          error.mockRestore();
        }
      });
    });

    it('skips when customer has no userId', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      mockCustomersRetrieve.mockResolvedValue({
        id: MOCK_CUSTOMER_ID,
        deleted: false,
        metadata: {},
      });

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('calls updateTenantStatus WRITE_LOCKED on subscription deletion', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      await deliver();

      expect(mockSyncTenantStatusInProvisionedNetworks).toHaveBeenCalledWith(
        MOCK_ORG_ID,
        'write-locked',
      );
    });

    it('fails the delivery when Aurora WRITE_LOCK fails, so SQS retries it', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      mockSyncTenantStatusInProvisionedNetworks.mockResolvedValue(
        regionSyncFailure(new Error('Aurora API error')),
      );

      await expect(deliver()).rejects.toThrow('tenant status sync failed for: aurora');

      // The grace period is already recorded when the lock is attempted
      expect(updatedKeys()).toEqual([ORG_KEY]);
    });
  });

  // -----------------------------------------------------------------------
  // customer.deleted
  // -----------------------------------------------------------------------
  describe('customer.deleted', () => {
    // Deleting the customer in Stripe is the standing response to trial abuse, so
    // terminating the account is its intended meaning.
    it('starts the full account deletion', async () => {
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID } }),
      );

      await deliver();

      expect(mockStartDeletion).toHaveBeenCalledWith({
        userId: MOCK_USER_ID,
        customerId: MOCK_CUSTOMER_ID,
        orgId: MOCK_ORG_ID,
        caller: 'customer.deleted',
      });
      // The teardown owns every write from here; the handler makes none.
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });

    it('alerts and does not tear the account down when the customer is a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({
          metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, billing_mode: 'contract' },
        }),
      );

      await deliver();

      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'customer_deleted',
          eventType: 'customer.deleted',
          customerId: MOCK_CUSTOMER_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('reads userId from the event payload and never calls Stripe customers.retrieve', async () => {
      setupStripeEvent('customer.deleted', mockCustomerObject());

      await deliver();

      expect(mockCustomersRetrieve).not.toHaveBeenCalled();
    });

    // The deletion record and the sweeper own retries, so the worker always
    // acknowledges this event.
    it('acknowledges when customer.deleted has no userId in metadata', async () => {
      setupStripeEvent('customer.deleted', mockCustomerObject({ metadata: {} }));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await deliver();

        expect(mockStartDeletion).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it('emits a DunningEscalation metric with reason customer_deleted', async () => {
      setupStripeEvent('customer.deleted', mockCustomerObject());

      await deliver();

      const emissions = dunningEmissions();
      expect(
        emissions.some(
          (e) =>
            (e as { stage?: string }).stage === 'canceled' &&
            (e as { reason?: string }).reason === 'customer_deleted',
        ),
      ).toBe(true);
    });

    it('alerts and does not tear the account down when the billing row is manual', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID } }),
      );
      setupStoredGraceState({ subscriptionStatus: SubscriptionStatus.Manual });

      await deliver();

      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'customer_deleted',
          eventType: 'customer.deleted',
          customerId: MOCK_CUSTOMER_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('alerts and does not tear the account down when the billing row is a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID } }),
      );
      setupStoredGraceState({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: 'contract',
      });

      await deliver();

      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({ eventType: 'customer.deleted', orgId: MOCK_ORG_ID }),
      );
      warn.mockRestore();
    });

    it('alerts from the manual row found by customer id when the customer names no org', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID } }),
      );
      ddbMock.on(ScanCommand).resolves({
        Items: [
          marshall({
            pk: `ORG#${MOCK_ORG_ID}`,
            sk: 'SUBSCRIPTION',
            orgId: MOCK_ORG_ID,
            userId: MOCK_USER_ID,
            stripeCustomerId: MOCK_CUSTOMER_ID,
            subscriptionStatus: SubscriptionStatus.Manual,
          }),
        ],
      });

      await deliver();

      expect(mockStartDeletion).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          eventType: 'customer.deleted',
          customerId: MOCK_CUSTOMER_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      warn.mockRestore();
    });

    it('passes no orgId through when the customer metadata carries none', async () => {
      setupStripeEvent(
        'customer.deleted',
        mockCustomerObject({ metadata: { userId: MOCK_USER_ID } }),
      );

      await deliver();

      expect(mockStartDeletion).toHaveBeenCalledWith(
        expect.objectContaining({ userId: MOCK_USER_ID, orgId: undefined }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // customer.subscription.trial_will_end
  // -----------------------------------------------------------------------
  describe('customer.subscription.trial_will_end', () => {
    it('writes no billing update for trial_will_end', async () => {
      setupStripeEvent('customer.subscription.trial_will_end', mockSubscription());

      await deliver();
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // invoice.payment_succeeded
  // -----------------------------------------------------------------------
  describe('invoice.payment_succeeded', () => {
    it('leaves the billing row and the tenants alone when an invoice is paid', async () => {
      // Stripe bills a metered subscription's last period after it ends the
      // subscription, so a paid invoice says nothing about whether one is live.
      setupStripeEvent('invoice.payment_succeeded', mockInvoice());

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toStrictEqual([]);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(mockCustomersRetrieve).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // invoice.payment_failed
  // -----------------------------------------------------------------------
  describe('invoice.payment_failed', () => {
    it('leaves the billing row alone when an invoice fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('invoice.payment_failed', mockInvoice());

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toStrictEqual([]);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      warn.mockRestore();
    });

    it('alerts and does not count a contract invoice as a failed card', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 1,
          parent: {
            type: 'subscription_details',
            subscription_details: {
              metadata: { billing_mode: 'contract', orgId: MOCK_ORG_ID },
              subscription: MOCK_SUBSCRIPTION_ID,
            },
          },
        }),
      );

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'payment_failed',
          eventType: 'invoice.payment_failed',
          invoiceId: 'in_test_001',
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          orgId: MOCK_ORG_ID,
        }),
      );
      expect(dunningEmissions()).toHaveLength(0);
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not count a failed card when the contract row is found by customer id', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({ attempt_count: 1, last_finalization_error: { code: 'card_declined' } }),
      );
      setupCustomerRetrieveWithoutOrg();
      ddbMock.on(ScanCommand).resolves({
        Items: [
          marshall({
            pk: `ORG#${MOCK_ORG_ID}`,
            sk: 'SUBSCRIPTION',
            orgId: MOCK_ORG_ID,
            userId: MOCK_USER_ID,
            stripeCustomerId: MOCK_CUSTOMER_ID,
            subscriptionStatus: SubscriptionStatus.Manual,
            billingMode: 'contract',
          }),
        ],
      });

      await deliver();

      expect(dunningEmissions()).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'payment_failed',
          orgId: MOCK_ORG_ID,
          customerId: MOCK_CUSTOMER_ID,
        }),
      );
      warn.mockRestore();
    });

    it('still counts a failed card when only another customer’s subscription is a contract', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 1,
          last_finalization_error: { code: 'card_declined' },
          parent: { subscription_details: { subscription: 'sub_other' } },
        }),
      );
      mockSubscriptionsRetrieve.mockResolvedValue({
        id: 'sub_other',
        customer: 'cus_other',
        metadata: { billing_mode: 'contract' },
      });

      await deliver();

      expect(dunningEmissions()).toMatchObject([
        { stage: 'entered', reason: 'card_declined', attemptBucket: '1' },
      ]);
    });

    it('does not count a send_invoice failure as a failed card', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({ collection_method: 'send_invoice', attempt_count: 1 }),
      );

      await deliver();

      expect(dunningEmissions()).toHaveLength(0);
    });

    it('does not count a card when the lookup fails, and counts once the invoice is known not to be a contract', async () => {
      const claimed = new Set<string>();
      ddbMock.on(PutItemCommand).callsFake((input) => {
        if (input.Item?.sk?.S !== 'CARD_FAILURE_METRIC') return {};
        const key = `${input.Item.pk?.S}/${input.Item.sk.S}`;
        if (claimed.has(key)) {
          throw new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });
        }
        claimed.add(key);
        return {};
      });
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 1,
          last_finalization_error: { code: 'card_declined' },
        }),
      );
      mockCustomersRetrieve.mockRejectedValueOnce(new Error('stripe down'));

      await expect(deliver()).rejects.toThrow('stripe down');
      expect(dunningEmissions()).toHaveLength(0);

      await deliver();

      expect(dunningEmissions()).toMatchObject([
        { stage: 'entered', reason: 'card_declined', attemptBucket: '1' },
      ]);
    });

    it('does not count a contract invoice when the customer lookup fails', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 1,
          metadata: { billing_mode: 'contract' },
        }),
      );
      mockCustomersRetrieve.mockRejectedValue(new Error('stripe down'));

      await deliver();

      expect(dunningEmissions()).toHaveLength(0);
    });

    it('does not count a send_invoice failure when the customer lookup fails', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({ collection_method: 'send_invoice', attempt_count: 1 }),
      );
      mockCustomersRetrieve.mockRejectedValue(new Error('stripe down'));

      await expect(deliver()).rejects.toThrow('stripe down');
      expect(dunningEmissions()).toHaveLength(0);
    });
  });

  describe('invoice.overdue', () => {
    it('alerts and does not lock the account when a contract invoice is overdue', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent(
        'invoice.overdue',
        mockInvoice({
          parent: {
            subscription_details: {
              metadata: { billing_mode: 'contract', orgId: MOCK_ORG_ID },
              subscription: MOCK_SUBSCRIPTION_ID,
            },
          },
        }),
      );

      await deliver();

      expect(warn).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'invoice_overdue',
          eventType: 'invoice.overdue',
          invoiceId: 'in_test_001',
          orgId: MOCK_ORG_ID,
        }),
      );
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      expect(mockStartDeletion).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('does not alert or change the account when the overdue invoice is not a contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      setupStripeEvent('invoice.overdue', mockInvoice());

      await deliver();

      expect(warn).not.toHaveBeenCalledWith('[contract-billing] alert', expect.anything());
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockSyncTenantStatusInProvisionedNetworks).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  // -----------------------------------------------------------------------
  // Error handling & edge cases
  // -----------------------------------------------------------------------
  // -----------------------------------------------------------------------
  // Completion signal: what an integration test polls to know the worker is done
  // -----------------------------------------------------------------------
  describe('completion signal', () => {
    it('records the event as handled once its handler has run', async () => {
      setupStripeEvent('invoice.finalized', mockInvoice());

      await deliver();

      expect(ddbMock.commandCalls(PutItemCommand).map((call) => call.args[0].input)).toStrictEqual([
        {
          TableName: TABLE_NAME,
          Item: {
            pk: { S: `WEBHOOK#${MOCK_EVENT_ID}` },
            sk: { S: 'HANDLED' },
            eventType: { S: 'invoice.finalized' },
            handledAt: { S: expect.any(String) },
            ttl: { N: expect.any(String) },
          },
        },
      ]);
    });

    it('records nothing when the handler fails', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());
      ddbMock.on(UpdateItemCommand).rejects(new Error('DynamoDB update failed'));

      await expect(deliver()).rejects.toThrow('DynamoDB update failed');

      expect(ddbMock.commandCalls(PutItemCommand)).toStrictEqual([]);
    });

    it('acknowledges the event when the signal cannot be written', async () => {
      // The billing work is done; failing here would only run the handlers again.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setupStripeEvent('invoice.finalized', mockInvoice());
      ddbMock.on(PutItemCommand).rejects(new Error('DynamoDB put failed'));

      await expect(deliver()).resolves.toBeUndefined();
      errorSpy.mockRestore();
    });
  });

  describe('error handling & edge cases', () => {
    it('fails the delivery when UpdateItemCommand fails during processing', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());
      ddbMock.on(UpdateItemCommand).rejects(new Error('DynamoDB update failed'));

      await expect(deliver()).rejects.toThrow('DynamoDB update failed');
    });

    it('fails the delivery when stripe.customers.retrieve fails', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      mockCustomersRetrieve.mockRejectedValue(new Error('Stripe API error'));

      await expect(deliver()).rejects.toThrow('Stripe API error');
    });

    it('acknowledges an unhandled event type', async () => {
      setupStripeEvent('some.unknown.event', {});

      await deliver();
    });
  });

  // -----------------------------------------------------------------------
  // DunningEscalation metric (EMF via reportMetric)
  // -----------------------------------------------------------------------
  describe('DunningEscalation metric', () => {
    it('emits stage=entered on first payment_failed (attempt_count=1)', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 1,
          last_finalization_error: { code: 'card_declined' },
        }),
      );

      await deliver();

      const emissions = dunningEmissions();
      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toMatchObject({
        stage: 'entered',
        reason: 'card_declined',
        attemptBucket: '1',
        DunningEscalation: 1,
      });
      expect(emissions[0]._aws).toMatchObject({
        CloudWatchMetrics: [
          {
            Namespace: 'FilOne',
            Dimensions: [['stage', 'reason', 'attemptBucket']],
            Metrics: [{ Name: 'DunningEscalation', Unit: 'Count' }],
          },
        ],
      });
    });

    it('emits stage=retry on subsequent payment_failed (attempt_count>=2)', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 2,
          last_finalization_error: { code: 'insufficient_funds' },
        }),
      );

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'retry',
        reason: 'insufficient_funds',
        attemptBucket: '2',
      });
    });

    it('buckets attempt_count>=4 into "4+"', async () => {
      setupStripeEvent(
        'invoice.payment_failed',
        mockInvoice({
          attempt_count: 5,
          last_finalization_error: { code: 'card_declined' },
        }),
      );

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'retry',
        attemptBucket: '4+',
      });
    });

    it('reports reason="unknown" when last_finalization_error missing', async () => {
      setupStripeEvent('invoice.payment_failed', mockInvoice({ attempt_count: 1 }));

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'entered',
        reason: 'unknown',
      });
    });

    it('emits stage=canceled with cancellation_details.reason=payment_failed', async () => {
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          cancellation_details: { reason: 'payment_failed' },
          latest_invoice: { id: 'in_latest', attempt_count: 3 },
        }),
      );
      setupCustomerRetrieve();

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'canceled',
        reason: 'payment_failed',
        attemptBucket: '3',
      });
    });

    it('does not emit stage=canceled from a delivery the write-lock fails', async () => {
      // The failed delivery is retried; emitting here would count the
      // cancellation once per attempt.
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();
      mockSyncTenantStatusInProvisionedNetworks.mockResolvedValue(
        regionSyncFailure(new Error('Aurora API error')),
      );

      await expect(deliver()).rejects.toThrow('tenant status sync failed for: aurora');

      expect(dunningEmissions()).toHaveLength(0);
    });

    it('labels canceled by cancellation_requested when voluntary', async () => {
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({
          cancellation_details: { reason: 'cancellation_requested' },
        }),
      );
      setupCustomerRetrieve();

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'canceled',
        reason: 'cancellation_requested',
        attemptBucket: 'unknown',
      });
      // Grace-period behavior must still run regardless of reason
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    });

    it('labels canceled as reason="unknown" when cancellation_details absent', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      await deliver();

      expect(dunningEmissions()[0]).toMatchObject({
        stage: 'canceled',
        reason: 'unknown',
      });
    });

    it('emits stage=recovered when Stripe moves the subscription from past_due to active', async () => {
      currentEvent = {
        id: MOCK_EVENT_ID,
        type: 'customer.subscription.updated',
        data: { object: mockSubscription(), previous_attributes: { status: 'past_due' } },
      };

      await deliver();

      expect(dunningEmissions()).toMatchObject([
        { stage: 'recovered', reason: 'past_due', attemptBucket: 'unknown' },
      ]);
    });

    it('emits stage=recovered for a recovery event that arrives after Stripe has canceled the subscription', async () => {
      currentEvent = {
        id: MOCK_EVENT_ID,
        type: 'customer.subscription.updated',
        data: { object: mockSubscription(), previous_attributes: { status: 'past_due' } },
      };
      mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription({ status: 'canceled' }));
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

      await deliver();

      expect(dunningEmissions()).toMatchObject([
        { stage: 'recovered', reason: 'past_due', attemptBucket: 'unknown' },
      ]);
      infoSpy.mockRestore();
    });

    it('does NOT emit recovered for a late past_due-to-unpaid event after Stripe has recovered', async () => {
      currentEvent = {
        id: MOCK_EVENT_ID,
        type: 'customer.subscription.updated',
        data: {
          object: mockSubscription({ status: 'unpaid' }),
          previous_attributes: { status: 'past_due' },
        },
      };
      mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription({ status: 'active' }));

      await deliver();

      expect(dunningEmissions()).toStrictEqual([]);
    });

    it('does NOT emit recovered on an update that leaves the status unchanged', async () => {
      currentEvent = {
        id: MOCK_EVENT_ID,
        type: 'customer.subscription.updated',
        data: { object: mockSubscription(), previous_attributes: { cancel_at_period_end: true } },
      };

      await deliver();

      expect(dunningEmissions()).toStrictEqual([]);
    });

    it('does NOT emit on unrelated events (customer.subscription.created)', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());

      await deliver();

      expect(dunningEmissions()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // InvoicePaid metric (EMF via reportMetric)
  // -----------------------------------------------------------------------
  describe('InvoicePaid metric', () => {
    function invoicePaidEmissions(): MetricEvent[] {
      return reportMetricMock.mock.calls
        .map(([event]) => event)
        .filter((e) => (e as { InvoicePaid?: unknown }).InvoicePaid === 1);
    }

    it('emits one InvoicePaid event on invoice.payment_succeeded', async () => {
      setupStripeEvent('invoice.payment_succeeded', mockInvoice());
      setupCustomerRetrieve();

      await deliver();

      const emissions = invoicePaidEmissions();
      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toMatchObject({ InvoicePaid: 1 });
      expect(emissions[0]._aws).toMatchObject({
        CloudWatchMetrics: [
          {
            Namespace: 'FilOne',
            Dimensions: [[]],
            Metrics: [{ Name: 'InvoicePaid', Unit: 'Count' }],
          },
        ],
      });
    });

    it('does not emit even when invoice.customer is null', async () => {
      setupStripeEvent('invoice.payment_succeeded', mockInvoice({ customer: null }));

      await deliver();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(invoicePaidEmissions()).toHaveLength(0);
    });

    it('does NOT emit on invoice.payment_failed', async () => {
      setupStripeEvent('invoice.payment_failed', mockInvoice({ attempt_count: 1 }));

      await deliver();

      expect(invoicePaidEmissions()).toHaveLength(0);
    });

    it('does NOT emit on unrelated events (customer.subscription.created)', async () => {
      setupStripeEvent('customer.subscription.created', mockSubscription());

      await deliver();

      expect(invoicePaidEmissions()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // InvoiceFinalized metric (EMF via reportMetric)
  // -----------------------------------------------------------------------
  describe('InvoiceFinalized metric', () => {
    function invoiceFinalizedEmissions(): MetricEvent[] {
      return reportMetricMock.mock.calls
        .map(([event]) => event)
        .filter((e) => (e as { InvoiceFinalized?: unknown }).InvoiceFinalized === 1);
    }

    it('emits one InvoiceFinalized event on invoice.finalized', async () => {
      setupStripeEvent('invoice.finalized', mockInvoice());

      await deliver();

      const emissions = invoiceFinalizedEmissions();
      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toMatchObject({ InvoiceFinalized: 1 });
      expect(emissions[0]._aws).toMatchObject({
        CloudWatchMetrics: [
          {
            Namespace: 'FilOne',
            Dimensions: [[]],
            Metrics: [{ Name: 'InvoiceFinalized', Unit: 'Count' }],
          },
        ],
      });
    });

    it('does NOT emit on invoice.finalization_failed', async () => {
      setupStripeEvent('invoice.finalization_failed', mockInvoice());

      await deliver();

      expect(invoiceFinalizedEmissions()).toHaveLength(0);
    });

    it('does NOT emit on invoice.payment_succeeded', async () => {
      setupStripeEvent('invoice.payment_succeeded', mockInvoice());
      setupCustomerRetrieve();

      await deliver();

      expect(invoiceFinalizedEmissions()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // InvoiceFinalizationFailed metric (EMF via reportMetric)
  // -----------------------------------------------------------------------
  describe('InvoiceFinalizationFailed metric', () => {
    function invoiceFinalizationFailedEmissions(): MetricEvent[] {
      return reportMetricMock.mock.calls
        .map(([event]) => event)
        .filter(
          (e) => (e as { InvoiceFinalizationFailed?: unknown }).InvoiceFinalizationFailed === 1,
        );
    }

    it('emits with reason from last_finalization_error.code', async () => {
      setupStripeEvent(
        'invoice.finalization_failed',
        mockInvoice({ last_finalization_error: { code: 'tax_calculation_failed' } }),
      );

      await deliver();

      const emissions = invoiceFinalizationFailedEmissions();
      expect(emissions).toHaveLength(1);
      expect(emissions[0]).toMatchObject({
        reason: 'tax_calculation_failed',
        InvoiceFinalizationFailed: 1,
      });
      expect(emissions[0]._aws).toMatchObject({
        CloudWatchMetrics: [
          {
            Namespace: 'FilOne',
            Dimensions: [['reason']],
            Metrics: [{ Name: 'InvoiceFinalizationFailed', Unit: 'Count' }],
          },
        ],
      });
    });

    it('emits with reason="unknown" when last_finalization_error missing', async () => {
      setupStripeEvent('invoice.finalization_failed', mockInvoice());

      await deliver();

      expect(invoiceFinalizationFailedEmissions()[0]).toMatchObject({
        reason: 'unknown',
      });
    });

    it('does NOT emit on invoice.finalized', async () => {
      setupStripeEvent('invoice.finalized', mockInvoice());

      await deliver();

      expect(invoiceFinalizationFailedEmissions()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // orgId backfill — the org id keys the row, and every lifecycle job
  // reads the attribute off it, so each writer stamps it from Stripe metadata.
  // if_not_exists is the do-not-overwrite guarantee: a stored orgId wins over
  // whatever the metadata carries. Metadata that names no org names no row
  // either, and that write is refused outright.
  // -----------------------------------------------------------------------
  describe('orgId backfill', () => {
    let errorSpy: MockInstance;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    function expectOrgIdBackfilled() {
      expect(updatedKeys()).toEqual([ORG_KEY]);
      const input = updateInputs()[0];
      expect(input.UpdateExpression).toContain('orgId = if_not_exists(orgId, :orgId)');
      expect(input.ExpressionAttributeValues![':orgId']).toEqual({ S: MOCK_ORG_ID });
    }

    // A key built from a guessed org would put this subscription on another
    // org's partition, so nothing is written — and the delivery fails rather than
    // reporting success. The delivery fails, so it is retried and then
    // parked in the DLQ, where it can be redriven once the metadata is repaired.
    // Swallowing it consumes the event and the status change with it.
    async function expectRefusedAndRetryable(delivery: Promise<void>) {
      await expect(delivery).rejects.toThrow(MissingOrgIdError);
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    }

    it('subscription update persists orgId from subscription metadata when present', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ metadata: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID } }),
      );

      await deliver();

      expectOrgIdBackfilled();
    });

    it('subscription update persists orgId from customer metadata on the fallback path', async () => {
      setupStripeEvent('customer.subscription.updated', mockSubscription({ metadata: {} }));
      setupCustomerRetrieve();

      await deliver();

      expectOrgIdBackfilled();
    });

    // A subscription created before the metadata stamped an orgId still names
    // its user, and that alone used to take the no-fetch path and reach the
    // store with no org — a permanent 500 for every status change on every
    // legacy subscription. The customer is where the org actually is.
    it('subscription update falls back to customer metadata when the subscription names only the user', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ metadata: { userId: MOCK_USER_ID } }),
      );
      setupCustomerRetrieve();

      await deliver();

      expectOrgIdBackfilled();
      expect(mockCustomersRetrieve).toHaveBeenCalledTimes(1);
    });

    it('subscription update writes nothing when neither the subscription nor the customer names an org', async () => {
      setupStripeEvent(
        'customer.subscription.updated',
        mockSubscription({ metadata: { userId: MOCK_USER_ID } }),
      );
      setupCustomerRetrieveWithoutOrg();

      await expectRefusedAndRetryable(deliver());
    });

    it('subscription deleted persists orgId from customer metadata', async () => {
      setupStripeEvent('customer.subscription.deleted', mockSubscription());
      setupCustomerRetrieve();

      await deliver();

      expectOrgIdBackfilled();
    });

    it('subscription deleted writes nothing when metadata carries no orgId', async () => {
      setupStripeEvent(
        'customer.subscription.deleted',
        mockSubscription({ metadata: { userId: MOCK_USER_ID } }),
      );
      setupCustomerRetrieveWithoutOrg();

      await expectRefusedAndRetryable(deliver());
    });
  });

  describe('checkout.session.completed', () => {
    it('records the card from this session and does not make it the customer default', async () => {
      process.env.CONTRACT_CARD_CONVERSION_ENABLED = 'true';
      mockSetupIntentsRetrieve.mockResolvedValue({
        id: 'seti_one',
        status: 'succeeded',
        customer: MOCK_CUSTOMER_ID,
        payment_method: 'pm_saved',
      });
      mockPaymentMethodsRetrieve.mockResolvedValue({
        id: 'pm_saved',
        type: 'card',
        customer: MOCK_CUSTOMER_ID,
        card: { exp_month: 12, exp_year: 2030 },
      });
      ddbMock.on(GetItemCommand).resolves({
        Item: marshall({
          orgId: MOCK_ORG_ID,
          conversionId: 'cc_any',
          state: 'previewed',
          cardSetupSessionId: 'cs_current',
          cardSetupSessionIds: ['cs_current'],
          material: {
            snapshot: { storedStripeCustomerId: MOCK_CUSTOMER_ID },
            terms: { collectionMethod: 'charge_automatically' },
          },
        }),
      });
      setupStripeEvent('checkout.session.completed', {
        id: 'cs_current',
        mode: 'setup',
        customer: MOCK_CUSTOMER_ID,
        setup_intent: 'seti_one',
        metadata: {
          purpose: 'save_card',
          orgId: MOCK_ORG_ID,
          filone_conversion_id: 'cc_any',
        },
      });

      await deliver();

      expect(mockCustomersUpdate).not.toHaveBeenCalledWith(MOCK_CUSTOMER_ID, {
        invoice_settings: { default_payment_method: 'pm_saved' },
      });
      expect(mockSetupIntentsRetrieve).toHaveBeenCalledWith('seti_one');
      expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
      expect(mockSubscriptionsList).not.toHaveBeenCalled();
      expect(mockStartDeletion).not.toHaveBeenCalled();
    });
  });

  describe('invoice.created', () => {
    it('reads the subscription once and does not invoke for an ordinary invoice', async () => {
      process.env.CONTRACT_CONVERSION_FUNCTION_NAME = 'contract-conversion';
      setupStripeEvent('invoice.created', {
        ...mockInvoice(),
        subscription: MOCK_SUBSCRIPTION_ID,
      });
      mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription());

      await deliver();

      expect(mockSubscriptionsRetrieve).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });

    it('alerts when the hold reports a first-invoice mismatch', async () => {
      process.env.CONTRACT_CONVERSION_FUNCTION_NAME = 'contract-conversion';
      setupStripeEvent('invoice.created', {
        ...mockInvoice(),
        id: 'in_held',
        subscription: MOCK_SUBSCRIPTION_ID,
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        mockSubscription({
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            filone_conversion_id: 'cc_any',
          },
        }),
      );
      mockLambdaSend.mockResolvedValue({
        Payload: Buffer.from(
          JSON.stringify({
            ok: true,
            action: 'hold_invoice',
            invoiceId: 'in_held',
            held: true,
            alert: 'amount',
          }),
        ),
      });
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await deliver();

      expect(mockSubscriptionsRetrieve).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'first_invoice_mismatch',
          eventType: 'invoice.created',
          orgId: MOCK_ORG_ID,
          subscriptionId: MOCK_SUBSCRIPTION_ID,
          invoiceId: 'in_held',
          reason: 'amount',
        }),
      );
      warned.mockRestore();
    });

    it('rethrows a self-serve subscription read failure and does not alert', async () => {
      process.env.CONTRACT_CONVERSION_FUNCTION_NAME = 'contract-conversion';
      setupStripeEvent('invoice.created', {
        ...mockInvoice(),
        subscription: MOCK_SUBSCRIPTION_ID,
      });
      mockSubscriptionsRetrieve.mockRejectedValue(new Error('stripe down'));
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(deliver()).rejects.toThrow('stripe down');

      expect(mockLambdaSend).not.toHaveBeenCalled();
      expect(mockSubscriptionsRetrieve).toHaveBeenCalledTimes(1);
      expect(warned).not.toHaveBeenCalled();
      warned.mockRestore();
    });

    it('fails the delivery when the hold throws and holds on the next delivery', async () => {
      process.env.CONTRACT_CONVERSION_FUNCTION_NAME = 'contract-conversion';
      setupStripeEvent('invoice.created', {
        ...mockInvoice(),
        id: 'in_held',
        subscription: MOCK_SUBSCRIPTION_ID,
      });
      mockSubscriptionsRetrieve.mockResolvedValue(
        mockSubscription({
          metadata: {
            userId: MOCK_USER_ID,
            orgId: MOCK_ORG_ID,
            filone_conversion_id: 'cc_any',
          },
        }),
      );
      mockLambdaSend.mockRejectedValueOnce(new Error('hold down')).mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({
            ok: true,
            action: 'hold_invoice',
            invoiceId: 'in_held',
            held: true,
          }),
        ),
      });
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(deliver()).rejects.toThrow('hold down');
      expect(warned).toHaveBeenCalledWith(
        '[contract-billing] alert',
        expect.objectContaining({
          kind: 'hold_invoke_failed',
          reason: 'hold_invoke_failed',
          invoiceId: 'in_held',
        }),
      );

      await deliver();

      expect(mockLambdaSend).toHaveBeenCalledTimes(2);
      warned.mockRestore();
    });
  });
});
