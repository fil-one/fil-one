import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { Resource } from 'sst';
import type { UsageReportingWorkerPayload } from './usage-reporting-worker.ts';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    UserInfoTable: { name: 'UserInfoTable' },
    StripePriceId: { value: '' },
  },
}));

const mockMeterEventsCreate = vi.fn().mockResolvedValue({});
const mockMetersRetrieve = vi.fn();
const mockCustomersUpdate = vi.fn().mockResolvedValue({});
const mockCustomersRetrieve = vi.fn();
const mockSubscriptionsRetrieve = vi.fn();
const mockSubscriptionsList = vi.fn();
const mockGetCustomerExistence = vi.hoisted(() => vi.fn());
vi.mock('../lib/stripe-client.ts', () => ({
  getStripeClient: () => ({
    billing: {
      meterEvents: { create: mockMeterEventsCreate },
      meters: { retrieve: mockMetersRetrieve },
    },
    customers: { update: mockCustomersUpdate, retrieve: mockCustomersRetrieve },
    subscriptions: { retrieve: mockSubscriptionsRetrieve, list: mockSubscriptionsList },
  }),
  updateCustomerMetadata: (customerId: string, metadata: Record<string, string>) =>
    mockCustomersUpdate(customerId, { metadata }),
  isStripeResourceMissing: (err: unknown) =>
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'resource_missing',
  getCustomerExistence: (...args: unknown[]) => mockGetCustomerExistence(...args),
}));

const mockEmitStripeCustomersOutOfSync = vi.hoisted(() => vi.fn());
const mockStartDeletion = vi.fn(async (_params: unknown) => undefined);
vi.mock('../lib/deletion-from-stripe.ts', () => ({
  startDeletionFromStripe: (params: unknown) => mockStartDeletion(params),
}));

vi.mock('../lib/usage-worker-metrics.ts', () => ({
  emitStripeCustomersOutOfSync: (...args: unknown[]) => mockEmitStripeCustomersOutOfSync(...args),
}));

const {
  mockGetTenantUsageMetrics,
  mockAuroraIsTenantReady,
  mockFthIsTenantReady,
  mockAuroraGetTenantStatus,
  mockFthGetTenantStatus,
  mockAuroraUpdateTenantStatus,
  mockFthUpdateTenantStatus,
  auroraOrchestrator,
  fthOrchestrator,
} = vi.hoisted(() => {
  const mockGetTenantUsageMetrics = vi.fn();
  const mockAuroraIsTenantReady = vi.fn();
  const mockFthIsTenantReady = vi.fn();
  const mockAuroraGetTenantStatus = vi.fn();
  const mockFthGetTenantStatus = vi.fn();
  const mockAuroraUpdateTenantStatus = vi.fn();
  const mockFthUpdateTenantStatus = vi.fn();
  return {
    mockGetTenantUsageMetrics,
    mockAuroraIsTenantReady,
    mockFthIsTenantReady,
    mockAuroraGetTenantStatus,
    mockFthGetTenantStatus,
    mockAuroraUpdateTenantStatus,
    mockFthUpdateTenantStatus,
    auroraOrchestrator: {
      id: 'aurora',
      regions: ['eu-west-1'],
      isTenantReady: mockAuroraIsTenantReady,
      getTenantUsageMetrics: mockGetTenantUsageMetrics,
      getTenantStatus: mockAuroraGetTenantStatus,
      updateTenantStatus: mockAuroraUpdateTenantStatus,
    },
    fthOrchestrator: {
      id: 'fth',
      regions: ['us-east-1'],
      isTenantReady: mockFthIsTenantReady,
      getTenantUsageMetrics: mockGetTenantUsageMetrics,
      getTenantStatus: mockFthGetTenantStatus,
      updateTenantStatus: mockFthUpdateTenantStatus,
    },
  };
});
vi.mock('../lib/aurora/aurora-orchestrator.ts', () => ({ auroraOrchestrator }));
vi.mock('../lib/fth/fth-orchestrator.ts', () => ({ createFthOrchestrator: () => fthOrchestrator }));
vi.mock('../lib/service-orchestrator-registry.ts', () => ({
  getAvailableOrchestrators: () => [auroraOrchestrator, fthOrchestrator],
}));
const mockIsOrgDeletedOrDeleting = vi.fn(async (_orgId: string) => false);

vi.mock('../lib/org-profile.ts', () => ({
  getOrgProfile: vi.fn(async (orgId: string) => ({ pk: { S: `ORG#${orgId}` } })),
  isOrgDeletedOrDeleting: (orgId: string) => mockIsOrgDeletedOrDeleting(orgId),
}));

const ddbMock = mockClient(DynamoDBClient);

process.env.STRIPE_METER_EVENT_NAME = 'storage_usage';
// Registry is mocked, so the value is irrelevant — only presence matters.
process.env.FILONE_STAGE = 'test';

import { handler } from './usage-reporting-worker.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const basePayload: UsageReportingWorkerPayload = {
  orgId: 'org-1',
  userId: 'user-1',
  orgName: 'Acme Corp',
  subscriptionId: 'sub_123',
  stripeCustomerId: 'cus_123',
  currentPeriodStart: '2024-01-01T00:00:00Z',
  subscriptionStatus: 'active',
  reportDate: '2024-01-15',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('usage-reporting-worker', () => {
  beforeEach(() => {
    ddbMock.reset();
    vi.clearAllMocks();
    ddbMock.on(PutItemCommand).resolves({});
    ddbMock.on(UpdateItemCommand).resolves({});
    // The billing identity a close-out checks before it disables anything: the
    // row names the same customer the payload does.
    ddbMock
      .on(GetItemCommand)
      .resolves({ Item: marshall({ stripeCustomerId: basePayload.stripeCustomerId }) });
    mockGetCustomerExistence.mockResolvedValue('deleted');
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_123', metadata: {} });
    mockSubscriptionsList.mockResolvedValue({ data: [] });
    mockMetersRetrieve.mockImplementation(async (id: string) => ({
      id,
      event_name: process.env.STRIPE_METER_EVENT_NAME,
    }));
    Resource.StripePriceId.value = '';
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_ALERTS_DM_USER_ID;
    mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });
    // Default: org provisioned in Aurora only (mirrors the previous Aurora-only basePayload).
    mockAuroraIsTenantReady.mockReturnValue('aurora-tenant-123');
    mockFthIsTenantReady.mockReturnValue(null);
    mockAuroraGetTenantStatus.mockResolvedValue({ kind: 'ok', status: 'active' });
    mockFthGetTenantStatus.mockResolvedValue({ kind: 'ok', status: 'active' });
    mockAuroraUpdateTenantStatus.mockResolvedValue(undefined);
    mockIsOrgDeletedOrDeleting.mockResolvedValue(false);
    mockFthUpdateTenantStatus.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // The payload was built by a scan that predates the deletion, so it must not
  // meter a customer being torn down or fight teardown over the tenant status.
  it('skips an org that is deleted or being deleted', async () => {
    mockIsOrgDeletedOrDeleting.mockResolvedValue(true);

    await handler(basePayload);

    expect(mockGetTenantUsageMetrics).not.toHaveBeenCalled();
    expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('calls getTenantUsageMetrics with auroraTenantId, not orgId', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

    await handler(basePayload);

    expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
      'aurora-tenant-123',
      expect.objectContaining({ interval: '1d' }),
    );
    expect(mockGetTenantUsageMetrics).not.toHaveBeenCalledWith('org-1', expect.anything());
  });

  it('reports usage to Stripe and writes audit record', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler(basePayload);

    expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
    expect(mockMetersRetrieve).not.toHaveBeenCalled();
    expect(mockMeterEventsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        event_name: 'storage_usage',
        payload: {
          stripe_customer_id: 'cus_123',
          value: '1000',
        },
      }),
    );

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    expect(putCalls).toHaveLength(1);
    const item = putCalls[0].args[0].input.Item!;
    expect(item.pk).toEqual({ S: 'ORG#org-1' });
    expect(item.sk).toEqual({ S: 'USAGE_REPORT#2024-01-15' });
    expect(item.reportedToStripe).toEqual({ BOOL: true });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
  });

  it('reports a self-serve org from the stored period when a Stripe price is configured', async () => {
    Resource.StripePriceId.value = 'price_configured';
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler(basePayload);

    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
    expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
      'aurora-tenant-123',
      expect.objectContaining({ from: basePayload.currentPeriodStart }),
    );
  });

  function meteredItem(start: number, end: number) {
    return {
      price: { id: 'price_gb', recurring: { usage_type: 'metered', meter: 'mtr_gb' } },
      current_period_start: start,
      current_period_end: end,
    };
  }

  function openContractSubscription(overrides?: Record<string, unknown>) {
    return {
      id: 'sub_123',
      status: 'active',
      customer: 'cus_123',
      metadata: { billing_mode: 'contract' },
      items: {
        data: [meteredItem(1_700_000_000, Math.floor(Date.now() / 1000) + 86_400)],
      },
      ...overrides,
    };
  }

  it('reports a contract on gb_month_meter using the period Stripe holds, not the stale payload date', async () => {
    process.env.STRIPE_METER_EVENT_NAME = 'gb_month_meter';
    mockSubscriptionsRetrieve.mockResolvedValue(openContractSubscription());
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler({
      ...basePayload,
      subscriptionStatus: 'manual',
      billingMode: 'contract',
      currentPeriodStart: '2020-01-01T00:00:00.000Z',
    });

    expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith('sub_123');
    expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
      'aurora-tenant-123',
      expect.objectContaining({ from: '2023-11-14T22:13:20.000Z' }),
    );
    expect(mockMetersRetrieve).toHaveBeenCalledWith('mtr_gb');
    expect(mockMeterEventsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        event_name: 'gb_month_meter',
        payload: { stripe_customer_id: 'cus_123', value: '1000' },
      }),
    );
    expect(mockStartDeletion).not.toHaveBeenCalled();
    process.env.STRIPE_METER_EVENT_NAME = 'storage_usage';
  });

  it('alerts and does not meter a contract whose Stripe period has not started', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = Math.floor(Date.now() / 1000) + 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: { data: [meteredItem(start, start + 86_400)] },
      }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(mockGetTenantUsageMetrics).not.toHaveBeenCalled();
    expect(mockStartDeletion).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({
        kind: 'usage_skipped',
        reason: 'no_open_period',
        subscriptionId: 'sub_123',
        orgId: 'org-1',
      }),
    );
    warn.mockRestore();
  });

  it('posts a usage skip to Slack when the alert env is set', async () => {
    const token = 'xoxb-000000000000-YOUR_BOT_TOKEN_HERE';
    const userId = 'U0123456789';
    process.env.SLACK_BOT_TOKEN = token;
    process.env.SLACK_ALERTS_DM_USER_ID = userId;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ metadata: {}, status: 'active' }),
    );
    mockCustomersRetrieve.mockResolvedValue({
      id: 'cus_123',
      metadata: { billing_mode: 'contract' },
    });
    mockSubscriptionsList.mockResolvedValue({
      data: [{ id: 'sub_contract', status: 'active', metadata: { billing_mode: 'contract' } }],
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://slack.com/api/chat.postMessage');
    if (typeof init?.body !== 'string') throw new Error('Slack request body was not text.');
    expect(JSON.parse(init.body)).toMatchObject({
      channel: userId,
      text: expect.stringContaining('tagged_contract_sibling'),
    });
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${token}` });
    warn.mockRestore();
  });

  it('logs a usage skip when the Slack env is still the deploy placeholder', async () => {
    process.env.SLACK_BOT_TOKEN = 'unset';
    process.env.SLACK_ALERTS_DM_USER_ID = 'unset';
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handler({
      ...basePayload,
      subscriptionId: undefined,
      subscriptionStatus: 'manual',
      billingMode: 'contract',
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'missing_subscription' }),
    );
    warn.mockRestore();
  });

  it('alerts and does not meter a contract row that names no subscription', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handler({
      ...basePayload,
      subscriptionId: undefined,
      subscriptionStatus: 'manual',
      billingMode: 'contract',
    });

    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({
        kind: 'usage_skipped',
        reason: 'missing_subscription',
        orgId: 'org-1',
      }),
    );
    warn.mockRestore();
  });

  it('alerts and does not meter a canceled contract subscription', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(openContractSubscription({ status: 'canceled' }));

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(mockStartDeletion).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'subscription_ended' }),
    );
    warn.mockRestore();
  });

  it('alerts and does not meter a contract row still pointing at an untagged trial', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ status: 'trialing', metadata: {} }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'not_tagged_contract' }),
    );
    warn.mockRestore();
  });

  it.each(['active', 'past_due', 'unpaid'] as const)(
    'meters a %s contract when the tag is on the customer and the period contains now',
    async (status) => {
      mockSubscriptionsRetrieve.mockResolvedValue(
        openContractSubscription({ metadata: {}, status }),
      );
      mockCustomersRetrieve.mockResolvedValue({
        id: 'cus_123',
        metadata: { billing_mode: 'contract' },
      });
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

      expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
      expect(mockStartDeletion).not.toHaveBeenCalled();
    },
  );

  it('does not meter an untagged subscription when a tagged contract subscription exists', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ metadata: {}, status: 'active' }),
    );
    mockCustomersRetrieve.mockResolvedValue({
      id: 'cus_123',
      metadata: { billing_mode: 'contract' },
    });
    mockSubscriptionsList.mockResolvedValue({
      data: [{ id: 'sub_contract', status: 'past_due', metadata: { billing_mode: 'contract' } }],
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'tagged_contract_sibling' }),
    );
    warn.mockRestore();
  });

  it('does not meter the first of two metered items when no price is configured', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const periodEnd = Math.floor(Date.now() / 1000) + 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            meteredItem(1_700_000_000, periodEnd),
            {
              price: {
                id: 'price_other',
                recurring: { usage_type: 'metered', meter: 'mtr_other' },
              },
              current_period_start: 1_700_000_000,
              current_period_end: periodEnd,
            },
          ],
        },
      }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'ambiguous_metered_price' }),
    );
    warn.mockRestore();
  });

  it('does not meter a leftover when the tagged contract subscription is on the next page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ metadata: {}, status: 'active' }),
    );
    mockCustomersRetrieve.mockResolvedValue({
      id: 'cus_123',
      metadata: { billing_mode: 'contract' },
    });
    mockSubscriptionsList
      .mockResolvedValueOnce({
        data: [{ id: 'sub_old', status: 'canceled', metadata: {} }],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [
          { id: 'sub_contract', status: 'incomplete', metadata: { billing_mode: 'contract' } },
        ],
        has_more: false,
      });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockSubscriptionsList).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ starting_after: 'sub_old' }),
    );
    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'tagged_contract_sibling' }),
    );
    warn.mockRestore();
  });

  it('does not report a contract whose metered item uses a different meter', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockMetersRetrieve.mockResolvedValue({ id: 'mtr_contract', event_name: 'contract_storage' });
    const periodEnd = Math.floor(Date.now() / 1000) + 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            {
              price: {
                id: 'price_contract',
                recurring: { usage_type: 'metered', meter: 'mtr_contract' },
              },
              current_period_start: 1_700_000_000,
              current_period_end: periodEnd,
            },
          ],
        },
      }),
    );
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(mockGetTenantUsageMetrics).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({
        kind: 'usage_skipped',
        reason: 'meter_mismatch',
        orgId: 'org-1',
        subscriptionId: 'sub_123',
      }),
    );
    warn.mockRestore();
  });

  it('meters the only metered item when its price is not the configured Stripe price', async () => {
    Resource.StripePriceId.value = 'price_configured';
    mockMetersRetrieve.mockResolvedValue({ id: 'mtr_contract', event_name: 'storage_usage' });
    const periodEnd = Math.floor(Date.now() / 1000) + 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            {
              price: {
                id: 'price_contract',
                recurring: { usage_type: 'metered', meter: 'mtr_contract' },
              },
              current_period_start: 1_700_000_000,
              current_period_end: periodEnd,
            },
          ],
        },
      }),
    );
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
    expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
      'aurora-tenant-123',
      expect.objectContaining({ from: '2023-11-14T22:13:20.000Z' }),
    );
  });

  it('does not meter two metered items even when one is the configured Stripe price', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Resource.StripePriceId.value = 'price_gb';
    const periodEnd = Math.floor(Date.now() / 1000) + 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            meteredItem(1_700_000_000, periodEnd),
            {
              price: {
                id: 'price_other',
                recurring: { usage_type: 'metered', meter: 'mtr_other' },
              },
              current_period_start: 1_700_000_000,
              current_period_end: periodEnd,
            },
          ],
        },
      }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'ambiguous_metered_price' }),
    );
    warn.mockRestore();
  });

  it('does not meter a contract subscription that has no metered item', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Resource.StripePriceId.value = 'price_configured';
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            {
              price: { id: 'price_seat', recurring: { usage_type: 'licensed', meter: null } },
              current_period_start: 1_700_000_000,
              current_period_end: Math.floor(Date.now() / 1000) + 86_400,
            },
          ],
        },
      }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'metered_price_missing' }),
    );
    warn.mockRestore();
  });

  it('does not meter a trialing leftover when only the customer is tagged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ status: 'trialing', metadata: {} }),
    );
    mockCustomersRetrieve.mockResolvedValue({
      id: 'cus_123',
      metadata: { billing_mode: 'contract' },
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(mockCustomersRetrieve).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'not_tagged_contract' }),
    );
    warn.mockRestore();
  });

  it('does not meter a paused contract subscription', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(openContractSubscription({ status: 'paused' }));

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'not_meterable' }),
    );
    warn.mockRestore();
  });

  it('does not meter a subscription that belongs to a different Stripe customer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({ customer: 'cus_other' }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'wrong_customer' }),
    );
    warn.mockRestore();
  });

  it('meters the metered item when a licensed item is listed first', async () => {
    const licensedEnd = Math.floor(Date.now() / 1000) - 86_400;
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: {
          data: [
            {
              price: { recurring: { usage_type: 'licensed', meter: null } },
              current_period_start: 1_700_000_000,
              current_period_end: licensedEnd,
            },
            meteredItem(1_700_000_000, Math.floor(Date.now() / 1000) + 86_400),
          ],
        },
      }),
    );
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
    expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
      'aurora-tenant-123',
      expect.objectContaining({ from: '2023-11-14T22:13:20.000Z' }),
    );
  });

  it('alerts and does not meter when the contract period has already ended', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSubscriptionsRetrieve.mockResolvedValue(
      openContractSubscription({
        items: { data: [meteredItem(1_700_000_000, 1_700_086_400)] },
      }),
    );

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'no_open_period' }),
    );
    warn.mockRestore();
  });

  it('alerts and skips a missing contract subscription without starting deletion', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing = new Error('No such subscription') as Error & { code: string };
    missing.code = 'resource_missing';
    mockSubscriptionsRetrieve.mockRejectedValue(missing);

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockStartDeletion).not.toHaveBeenCalled();
    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[contract-billing] alert',
      expect.objectContaining({ kind: 'usage_skipped', reason: 'subscription_missing' }),
    );
    warn.mockRestore();
  });

  it('does not start deletion when a contract customer is confirmed deleted', async () => {
    mockSubscriptionsRetrieve.mockResolvedValue(openContractSubscription());
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2023-11-14T22:13:20.000Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    });
    const missing = new Error('No such customer') as Error & { code: string };
    missing.code = 'resource_missing';
    mockMeterEventsCreate.mockRejectedValueOnce(missing);
    mockGetCustomerExistence.mockResolvedValue('deleted');

    await handler({ ...basePayload, subscriptionStatus: 'manual', billingMode: 'contract' });

    expect(mockStartDeletion).not.toHaveBeenCalled();
    expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
    const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
    expect(item.lockAction).toEqual({ S: 'skipped:contract' });
  });

  it('skips Stripe when the period has no samples, still writes audit', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

    await handler(basePayload);

    expect(mockMeterEventsCreate).not.toHaveBeenCalled();

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    expect(putCalls).toHaveLength(1);
    const item = putCalls[0].args[0].input.Item!;
    expect(item.reportedToStripe).toEqual({ BOOL: false });
  });

  it('reports a zero average to Stripe when every sample in the period is zero', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2024-01-14T00:00:00.000Z', bytesUsed: 0 }],
      egress: [],
    });

    await handler(basePayload);

    expect(mockMeterEventsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { stripe_customer_id: basePayload.stripeCustomerId, value: '0' },
      }),
    );
    const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
    expect(item).toMatchObject({
      averageStorageGbUsed: { N: '0' },
      sampleCount: { N: '1' },
      reportedToStripe: { BOOL: true },
    });
  });

  it('propagates Stripe API failure', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1000 }],
      egress: [],
    });
    mockMeterEventsCreate.mockRejectedValueOnce(new Error('Stripe error'));

    await expect(handler(basePayload)).rejects.toThrow('Stripe error');
  });

  it('propagates orchestrator API failure', async () => {
    mockGetTenantUsageMetrics.mockRejectedValue(new Error('Aurora timeout'));

    await expect(handler(basePayload)).rejects.toThrow('Aurora timeout');
  });

  it('annotates usage metrics failures with org, orchestrator, and tenantId', async () => {
    mockGetTenantUsageMetrics.mockRejectedValue(
      new Error('FTH API request failed (403): client out of scope'),
    );
    mockAuroraIsTenantReady.mockReturnValue(null);
    mockFthIsTenantReady.mockReturnValue('fth-tenant-456');

    await expect(handler(basePayload)).rejects.toMatchObject({
      message: 'FTH API request failed (403): client out of scope',
      orgId: 'org-1',
      orchestratorId: 'fth',
      tenantId: 'fth-tenant-456',
    });
  });

  it('writes correct audit record fields', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({
      storage: [
        { timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500 },
        { timestamp: '2024-01-01T01:00:00Z', bytesUsed: 1500 },
      ],
      egress: [],
    });

    await handler(basePayload);

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const item = putCalls[0].args[0].input.Item!;
    expect(item.pk).toEqual({ S: 'ORG#org-1' });
    expect(item.sk).toEqual({ S: 'USAGE_REPORT#2024-01-15' });
    expect(item.orgId).toEqual({ S: 'org-1' });
    expect(item.sampleCount).toEqual({ N: '2' });
    expect(item.averageStorageBytesUsed).toEqual({ N: '1000' });
    expect(item.ttl).toBeDefined();
  });

  it('paid user records lockAction as skipped:paid', async () => {
    mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

    await handler(basePayload);

    expect(mockAuroraGetTenantStatus).not.toHaveBeenCalled();
    expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const item = putCalls[0].args[0].input.Item!;
    expect(item.lockAction).toEqual({ S: 'skipped:paid' });
  });

  describe('trial lock enforcement', () => {
    const trialPayload: UsageReportingWorkerPayload = {
      ...basePayload,
      subscriptionStatus: 'trialing',
    };

    it('trial under limits — no status change', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }], // 1 TB
      });

      await handler(trialPayload);

      expect(mockAuroraGetTenantStatus).toHaveBeenCalledOnce();
      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'active' });
    });

    it('trial storage exceeded — write-locked', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }], // 1.5 TB
        egress: [],
      });

      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('keeps a trial active when storage is over the default cap but under the account override', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }], // 1.5 TB
        egress: [],
      });

      await handler({ ...trialPayload, trialStorageLimitBytes: 5_000_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'active' });
    });

    it('write-locks a trial that exceeds its storage override and not the default cap', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
        egress: [],
      });

      await handler({ ...trialPayload, trialStorageLimitBytes: 100_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('disables a trial that exceeds its egress override and not the default cap', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 0 }],
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
      });

      await handler({ ...trialPayload, trialEgressLimitBytes: 100_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith('aurora-tenant-123', 'disabled');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'disabled' });
    });

    it('does not let a storage override raise the egress cap', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 0 }],
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 2_500_000_000_000 }], // 2.5 TB
      });

      await handler({ ...trialPayload, trialStorageLimitBytes: 5_000_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith('aurora-tenant-123', 'disabled');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'disabled' });
    });

    it('keeps a trial active when the stored caps are -1, so the defaults apply', async () => {
      // -1 is the unlimited sentinel. Used as the cap, this usage would lock.
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }], // 1 TB
      });

      await handler({
        ...trialPayload,
        trialStorageLimitBytes: -1,
        trialEgressLimitBytes: -1,
      });

      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'active' });
    });

    it('write-locks a trial whose storage cap is 0', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 0 }],
        egress: [],
      });

      await handler({ ...trialPayload, trialStorageLimitBytes: 0 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('write-locks a trial whose storage is exactly its override', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
        egress: [],
      });

      await handler({ ...trialPayload, trialStorageLimitBytes: 500_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('keeps a trial active when egress is over the default cap but under the account override', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 2_500_000_000_000 }], // 2.5 TB
      });

      await handler({ ...trialPayload, trialEgressLimitBytes: 5_000_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'active' });
    });

    it('write-locks a trial storing 1.5 TB when only the egress cap is overridden', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }], // 1.5 TB
        egress: [],
      });

      await handler({ ...trialPayload, trialEgressLimitBytes: 5_000_000_000_000 });

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('does not lock a paid account whose row still carries a low trial cap', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }],
        egress: [],
      });

      await handler({ ...basePayload, trialStorageLimitBytes: 1 });

      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'skipped:paid' });
    });

    it('trial egress exceeded — disabled', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 0 }],
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 2_500_000_000_000 }], // 2.5 TB
      });

      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith('aurora-tenant-123', 'disabled');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'disabled' });
    });

    it('trial both exceeded — disabled takes priority over write-locked', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }], // 1.5 TB
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 2_500_000_000_000 }], // 2.5 TB
      });

      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith('aurora-tenant-123', 'disabled');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'disabled' });
    });

    it('audit record includes totalEgressBytes', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [],
        egress: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 }], // 500 GB
      });

      await handler(trialPayload);

      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.totalEgressBytes).toEqual({ N: '500000000000' });
    });

    it('records error in lockAction when the status update fails', async () => {
      vi.useFakeTimers();
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }],
        egress: [],
      });
      // Fail every retry so the status-sync retry is exhausted and the failure
      // is recorded (a single transient failure would be retried away).
      mockAuroraUpdateTenantStatus.mockRejectedValue(new Error('Aurora down'));

      const run = handler(trialPayload);
      await vi.runAllTimersAsync();
      await run;

      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'error:sync-failed:aurora' });
    });
  });

  // -----------------------------------------------------------------------
  // STRIPE_METER_EVENT_NAME validation
  // -----------------------------------------------------------------------
  describe('STRIPE_METER_EVENT_NAME validation', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('throws a descriptive error when env var is unset', async () => {
      vi.stubEnv('STRIPE_METER_EVENT_NAME', undefined);
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await expect(handler(basePayload)).rejects.toThrow(
        'STRIPE_METER_EVENT_NAME env var is not set',
      );
      expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    });

    it('throws a descriptive error when env var is empty string', async () => {
      vi.stubEnv('STRIPE_METER_EVENT_NAME', '');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await expect(handler(basePayload)).rejects.toThrow(
        'STRIPE_METER_EVENT_NAME env var is not set',
      );
      expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    });

    it('validates env var even when usage is zero (fails fast on misconfig)', async () => {
      vi.stubEnv('STRIPE_METER_EVENT_NAME', '');
      mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

      await expect(handler(basePayload)).rejects.toThrow(
        'STRIPE_METER_EVENT_NAME env var is not set',
      );
      expect(mockMeterEventsCreate).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Stripe resource_missing — customer deleted upstream
  // -----------------------------------------------------------------------
  describe('Stripe resource_missing — customer deleted upstream', () => {
    function makeResourceMissingError(): Error {
      const err = new Error('No such customer: cus_123') as Error & { code: string };
      err.code = 'resource_missing';
      return err;
    }

    it('does not throw when Stripe returns resource_missing', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());

      await expect(handler(basePayload)).resolves.toBeUndefined();
    });

    it('audit record has reportedToStripe: false when meter event hits resource_missing', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());

      await handler(basePayload);

      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(1);
      const item = putCalls[0].args[0].input.Item!;
      expect(item.reportedToStripe).toEqual({ BOOL: false });
    });

    it('logs structured warn with orgId, subscriptionId, stripeCustomerId on resource_missing', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());

      await handler(basePayload);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Stripe customer missing'),
        expect.objectContaining({
          orgId: 'org-1',
          subscriptionId: 'sub_123',
          stripeCustomerId: 'cus_123',
          code: 'resource_missing',
        }),
      );

      warnSpy.mockRestore();
    });

    it('marks the subscription canceled and disables the tenant in all regions instead of enforcing trial locks when meter event hits resource_missing', async () => {
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }],
        egress: [],
      });
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());

      await handler(trialPayload);

      // The reconciliation starts the teardown — never the trial write-lock.
      expect(mockStartDeletion).toHaveBeenCalled();
      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item).toEqual(
        expect.objectContaining({
          lockAction: { S: 'disabled' },
          reportedToStripe: { BOOL: false },
        }),
      );
    });

    it('still propagates non-resource_missing Stripe errors', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });
      const err = new Error('rate limited') as Error & { code: string };
      err.code = 'rate_limit';
      mockMeterEventsCreate.mockRejectedValueOnce(err);

      await expect(handler(basePayload)).rejects.toThrow('rate limited');
    });
  });

  // -----------------------------------------------------------------------
  // Reconciliation — customer deleted in Stripe but our records still live
  // -----------------------------------------------------------------------
  describe('reconciliation when the Stripe customer was deleted', () => {
    const oneTbUsage = {
      storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
      egress: [],
    };

    function makeResourceMissingError(): Error {
      const err = new Error('No such customer: cus_123') as Error & { code: string };
      err.code = 'resource_missing';
      return err;
    }

    function auditItem() {
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(1);
      return putCalls[0].args[0].input.Item!;
    }

    // The audit that catches a customer deletion whose webhook was never
    // delivered, routed through the same entry point as customer.deleted.
    it('verifies the deletion, then starts the teardown and audits reconciled', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('deleted');

      await handler(basePayload);

      expect(mockGetCustomerExistence).toHaveBeenCalledWith('cus_123');
      expect(mockStartDeletion).toHaveBeenCalledWith({
        userId: 'user-1',
        customerId: 'cus_123',
        orgId: 'org-1',
        caller: 'usage-worker',
      });
      // The teardown owns every write from here.
      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);

      expect(auditItem()).toEqual(
        expect.objectContaining({
          orgSyncAction: { S: 'reconciled:customer-deleted' },
          // The reconciliation disabled the tenant on every provisioned network.
          lockAction: { S: 'disabled' },
          reportedToStripe: { BOOL: false },
        }),
      );
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });

    it('reconciles when the metadata sync (not the meter event) reports the customer missing', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockCustomersUpdate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('deleted');

      await handler(basePayload);

      expect(mockStartDeletion).toHaveBeenCalled();
      expect(auditItem()).toEqual(
        expect.objectContaining({
          orgSyncAction: { S: 'reconciled:customer-deleted' },
          lockAction: { S: 'disabled' },
          // The meter event succeeded before the metadata sync failed.
          reportedToStripe: { BOOL: true },
        }),
      );
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });

    it('refuses to reconcile when the customer never existed in this account', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('not-in-account');

      await handler(basePayload);

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const item = auditItem();
      expect(item.orgSyncAction).toEqual({ S: 'error:customer-not-in-account' });
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('refusing to reconcile'),
        expect.objectContaining({ orgId: 'org-1', stripeCustomerId: 'cus_123' }),
      );
      errorSpy.mockRestore();
    });

    it('does not reconcile when the customer actually exists (transient resource_missing)', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('exists');

      await handler(basePayload);

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      expect(auditItem()).toEqual(
        expect.objectContaining({
          orgSyncAction: { S: 'error:customer-missing-but-exists' },
          // Normal lock enforcement ran (paid subscription → skipped).
          lockAction: { S: 'skipped:paid' },
        }),
      );
      // The customer is alive — nothing is out of sync.
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });

    it('still enforces trial locks when the customer exists despite a transient resource_missing', async () => {
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }], // over limit
        egress: [],
      });
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('exists');

      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      expect(auditItem()).toEqual(
        expect.objectContaining({
          orgSyncAction: { S: 'error:customer-missing-but-exists' },
          lockAction: { S: 'write-locked' },
        }),
      );
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });

    it('reconciles a row that names no user, since the deletion is keyed by org', async () => {
      // The user id feeds the deletion trigger's logs and nowhere else. Skipping on a missing one left the tenant enabled for
      // a customer Stripe had deleted, and promised a next run that would find
      // the same absent attribute and skip again.
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('deleted');

      await handler({ ...basePayload, userId: undefined });

      expect(mockStartDeletion).toHaveBeenCalledWith({
        customerId: 'cus_123',
        orgId: 'org-1',
        caller: 'usage-worker',
      });
      const item = auditItem();
      expect(item.orgSyncAction).toEqual({ S: 'reconciled:customer-deleted' });
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });

    // startDeletionFromStripe never throws, so a failure to commit cannot break the
    // rest of the run; it logs for an operator and this pass still audits.
    it('completes the run when the deletion cannot be committed', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);
      mockMeterEventsCreate.mockRejectedValueOnce(makeResourceMissingError());
      mockGetCustomerExistence.mockResolvedValue('deleted');

      await expect(handler(basePayload)).resolves.toBeUndefined();

      expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
      expect(auditItem()).toEqual(
        expect.objectContaining({ orgSyncAction: { S: 'reconciled:customer-deleted' } }),
      );
    });

    it('emits StripeCustomersOutOfSync=0 on a normal run', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(oneTbUsage);

      await handler(basePayload);

      expect(mockGetCustomerExistence).not.toHaveBeenCalled();
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledTimes(1);
      expect(mockEmitStripeCustomersOutOfSync).toHaveBeenCalledWith(0);
    });
  });

  // -----------------------------------------------------------------------
  // Idempotency — running twice
  // -----------------------------------------------------------------------
  describe('idempotency — running twice', () => {
    it('Stripe meter event is created on every run', async () => {
      // When the orchestrator runs twice per day
      // Each worker invocation reports usage to Stripe independently.
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await handler(basePayload);
      await handler(basePayload);

      expect(mockMeterEventsCreate).toHaveBeenCalledTimes(2);
      // Both calls report the same usage value
      for (const call of mockMeterEventsCreate.mock.calls) {
        expect(call[0].payload.stripe_customer_id).toBe('cus_123');
        expect(call[0].payload.value).toBe('1000');
      }
    });

    it('DynamoDB audit record uses same pk/sk on both runs (safe overwrite)', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await handler(basePayload);
      await handler(basePayload);

      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(2);
      // Both writes target the same key — PutItem overwrites safely
      for (const call of putCalls) {
        const item = call.args[0].input.Item!;
        expect(item.pk).toEqual({ S: 'ORG#org-1' });
        expect(item.sk).toEqual({ S: 'USAGE_REPORT#2024-01-15' });
        expect(item.reportedToStripe).toEqual({ BOOL: true });
      }
    });

    it('zero usage — Stripe not called on either run, audit written twice', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

      await handler(basePayload);
      await handler(basePayload);

      expect(mockMeterEventsCreate).not.toHaveBeenCalled();
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(2);
      for (const call of putCalls) {
        expect(call.args[0].input.Item!.reportedToStripe).toEqual({ BOOL: false });
      }
    });

    it('trial enforcement skips Aurora update on second run when status already matches', async () => {
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockGetTenantUsageMetrics.mockResolvedValue(
        {
          storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_500_000_000_000 }],
          egress: [],
        }, // exceeds trial limit
      );

      // First run: tenant is active → should update to write-locked
      mockAuroraGetTenantStatus.mockResolvedValueOnce({ kind: 'ok', status: 'active' });
      await handler(trialPayload);

      // Second run: tenant is now write-locked (set by first run) → skip update
      mockAuroraGetTenantStatus.mockResolvedValueOnce({ kind: 'ok', status: 'write-locked' });
      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledTimes(1);
      // Both audit records still written
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(2);
      expect(putCalls[0].args[0].input.Item!.lockAction).toEqual({ S: 'write-locked' });
      expect(putCalls[1].args[0].input.Item!.lockAction).toEqual({ S: 'write-locked' });
    });

    it('paid user — no tenant enforcement on either run', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await handler(basePayload);
      await handler(basePayload);

      expect(mockAuroraGetTenantStatus).not.toHaveBeenCalled();
      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(2);
      for (const call of putCalls) {
        expect(call.args[0].input.Item!.lockAction).toEqual({ S: 'skipped:paid' });
      }
    });
  });

  // -----------------------------------------------------------------------
  // Org metadata sync to Stripe
  // -----------------------------------------------------------------------
  describe('org metadata sync', () => {
    it('syncs organization_name and storage to Stripe with latest snapshot', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [
          { timestamp: '2024-01-01T00:00:00Z', bytesUsed: 500_000_000_000 },
          { timestamp: '2024-01-01T01:00:00Z', bytesUsed: 1_500_000_000_000 },
        ],
        egress: [],
      });

      await handler(basePayload);

      expect(mockCustomersUpdate).toHaveBeenCalledOnce();
      expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
        metadata: {
          storage_used: '1.5 TB',
          organization_name: 'Acme Corp',
        },
      });
    });

    it('sync failure is swallowed and recorded in audit', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });
      mockCustomersUpdate.mockRejectedValueOnce(new Error('Stripe metadata error'));

      await expect(handler(basePayload)).resolves.toBeUndefined();

      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.orgSyncAction.S).toMatch(/^error:/);
    });

    it('skips sync when no org name and zero storage', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

      await handler({ ...basePayload, orgName: undefined });

      expect(mockCustomersUpdate).not.toHaveBeenCalled();
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.orgSyncAction).toEqual({ S: 'skipped:nothing-to-sync' });
    });

    it('syncs storage only when org name missing', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 2_000_000_000_000 }],
        egress: [],
      });

      await handler({ ...basePayload, orgName: undefined });

      expect(mockCustomersUpdate).toHaveBeenCalledOnce();
      expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
        metadata: { storage_used: '2 TB' },
      });
    });

    it('audit record includes orgSyncAction on success', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 1_000_000_000_000 }],
        egress: [],
      });

      await handler(basePayload);

      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.orgSyncAction).toEqual({ S: 'ok' });
    });

    it('syncs sub-GB storage with MB units', async () => {
      mockGetTenantUsageMetrics.mockResolvedValue(
        { storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed: 100_000_000 }], egress: [] }, // 100 MB
      );

      await handler({ ...basePayload, orgName: undefined });

      expect(mockCustomersUpdate).toHaveBeenCalledOnce();
      expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
        metadata: { storage_used: '100 MB' },
      });
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.orgSyncAction).toEqual({ S: 'ok' });
    });

    // ---------------------------------------------------------------------
    // Adaptive unit selection — storage formatted in B / KB / MB / GB / TB
    // ---------------------------------------------------------------------
    describe('adaptive storage units', () => {
      it.each([
        { label: 'bytes', bytesUsed: 500, expected: '500 B' },
        { label: 'kilobytes', bytesUsed: 1_000, expected: '1 KB' },
        { label: 'kilobytes (fractional)', bytesUsed: 1_500, expected: '1.5 KB' },
        { label: 'megabytes', bytesUsed: 5_200_000, expected: '5.2 MB' },
        { label: 'megabytes (round)', bytesUsed: 100_000_000, expected: '100 MB' },
        { label: 'gigabytes', bytesUsed: 10_000_000_000, expected: '10 GB' },
        { label: 'gigabytes (fractional)', bytesUsed: 1_500_000_000, expected: '1.5 GB' },
        { label: 'terabytes', bytesUsed: 1_000_000_000_000, expected: '1 TB' },
        { label: 'terabytes (fractional)', bytesUsed: 2_500_000_000_000, expected: '2.5 TB' },
      ])('formats $label as "$expected"', async ({ bytesUsed, expected }) => {
        mockGetTenantUsageMetrics.mockResolvedValue({
          storage: [{ timestamp: '2024-01-01T00:00:00Z', bytesUsed }],
          egress: [],
        });

        await handler({ ...basePayload, orgName: undefined });

        expect(mockCustomersUpdate).toHaveBeenCalledOnce();
        expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
          metadata: { storage_used: expected },
        });
      });

      it('uses currentStorageBytes (latest sample), not the average', async () => {
        // Two samples: average is 750 GB, latest snapshot is 1.5 TB
        mockGetTenantUsageMetrics.mockResolvedValue({
          storage: [
            { timestamp: '2024-01-01T00:00:00Z', bytesUsed: 0 },
            { timestamp: '2024-01-01T01:00:00Z', bytesUsed: 1_500_000_000_000 },
          ],
          egress: [],
        });

        await handler({ ...basePayload, orgName: undefined });

        expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
          metadata: { storage_used: '1.5 TB' },
        });
      });

      it('reports "0 B" when org name present and storage is zero', async () => {
        mockGetTenantUsageMetrics.mockResolvedValue({ storage: [], egress: [] });

        await handler(basePayload); // basePayload has orgName: 'Acme Corp'

        expect(mockCustomersUpdate).toHaveBeenCalledOnce();
        expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_123', {
          metadata: {
            storage_used: '0 B',
            organization_name: 'Acme Corp',
          },
        });
      });
    });
  });

  // -----------------------------------------------------------------------
  // Multi-region
  // -----------------------------------------------------------------------
  describe('multi-region', () => {
    const t = '2024-01-01T00:00:00Z';

    it('FTH-only trial org under limits: probes FTH, no status change, lockAction active', async () => {
      const fthOnlyPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockAuroraIsTenantReady.mockReturnValue(null);
      mockFthIsTenantReady.mockReturnValue('fth-client-9');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: t, bytesUsed: 500_000_000_000 }],
        egress: [{ timestamp: t, bytesUsed: 100_000_000_000 }],
      });

      await handler(fthOnlyPayload);

      expect(mockFthGetTenantStatus).toHaveBeenCalledWith('fth-client-9');
      expect(mockFthUpdateTenantStatus).not.toHaveBeenCalled();

      // Stripe meter must still be emitted
      expect(mockMeterEventsCreate).toHaveBeenCalledOnce();

      // Audit record must exist
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(1);
      const item = putCalls[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'active' });
    });

    it('FTH-only trial org over the storage limit gets write-locked via the FTH orchestrator', async () => {
      const fthOnlyPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockAuroraIsTenantReady.mockReturnValue(null);
      mockFthIsTenantReady.mockReturnValue('fth-client-9');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: t, bytesUsed: 1_500_000_000_000 }], // 1.5 TB
        egress: [],
      });

      await handler(fthOnlyPayload);

      expect(mockFthUpdateTenantStatus).toHaveBeenCalledWith('fth-client-9', 'write-locked');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('trial org in both regions: only the out-of-sync region is updated', async () => {
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockFthIsTenantReady.mockReturnValue('fth-client-9');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: t, bytesUsed: 1_500_000_000_000 }], // over limit per region sum
        egress: [],
      });
      // Aurora was already locked by a previous run; FTH still active.
      mockAuroraGetTenantStatus.mockResolvedValue({ kind: 'ok', status: 'write-locked' });
      mockFthGetTenantStatus.mockResolvedValue({ kind: 'ok', status: 'active' });

      await handler(trialPayload);

      expect(mockAuroraUpdateTenantStatus).not.toHaveBeenCalled();
      expect(mockFthUpdateTenantStatus).toHaveBeenCalledWith('fth-client-9', 'write-locked');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'write-locked' });
    });

    it('partial failure: Aurora locks but FTH update fails — lockAction error:sync-failed:fth, report still completes', async () => {
      vi.useFakeTimers();
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockFthIsTenantReady.mockReturnValue('fth-client-9');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: t, bytesUsed: 1_500_000_000_000 }],
        egress: [],
      });
      mockFthUpdateTenantStatus.mockRejectedValue(new Error('FTH API down'));

      const run = handler(trialPayload);
      await vi.runAllTimersAsync();
      await run;

      expect(mockAuroraUpdateTenantStatus).toHaveBeenCalledWith(
        'aurora-tenant-123',
        'write-locked',
      );
      expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(1);
      const item = putCalls[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'error:sync-failed:fth' });
    });

    it('persistent probe error in one region: the other region is still synced', async () => {
      vi.useFakeTimers();
      const trialPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'trialing',
      };
      mockFthIsTenantReady.mockReturnValue('fth-client-9');
      mockGetTenantUsageMetrics.mockResolvedValue({
        storage: [{ timestamp: t, bytesUsed: 1_500_000_000_000 }],
        egress: [],
      });
      mockAuroraGetTenantStatus.mockResolvedValue({ kind: 'error', cause: new Error('outage') });

      const promise = handler(trialPayload);
      await vi.runAllTimersAsync();
      await promise;

      expect(mockFthUpdateTenantStatus).toHaveBeenCalledWith('fth-client-9', 'write-locked');
      const item = ddbMock.commandCalls(PutItemCommand)[0].args[0].input.Item!;
      expect(item.lockAction).toEqual({ S: 'error:sync-failed:aurora' });
      vi.useRealTimers();
    });

    it('both regions: getTenantUsageMetrics called twice, Stripe value is sum in GB', async () => {
      const bothPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'active',
      };
      mockFthIsTenantReady.mockReturnValue('fth-client-9');

      mockGetTenantUsageMetrics.mockImplementation((tenantId: string) => {
        if (tenantId === 'aurora-tenant-123') {
          return Promise.resolve({
            storage: [{ timestamp: t, bytesUsed: 1_000_000_000_000 }],
            egress: [],
          });
        }
        // fth-client-9
        return Promise.resolve({
          storage: [{ timestamp: t, bytesUsed: 500_000_000_000 }],
          egress: [],
        });
      });

      await handler(bothPayload);

      // Must have fetched metrics for each region
      expect(mockGetTenantUsageMetrics).toHaveBeenCalledTimes(2);
      expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
        'aurora-tenant-123',
        expect.objectContaining({ interval: '1d' }),
      );
      expect(mockGetTenantUsageMetrics).toHaveBeenCalledWith(
        'fth-client-9',
        expect.objectContaining({ interval: '1d' }),
      );

      // Stripe meter value should be the sum: 1 TB + 500 GB = 1500 GB → '1500'
      expect(mockMeterEventsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ value: '1500' }),
        }),
      );

      const putCalls = ddbMock.commandCalls(PutItemCommand);
      expect(putCalls).toHaveLength(1);
      const record = unmarshall(putCalls[0].args[0].input.Item!);

      // Aggregate averageStorageBytesUsed is the sum across both regions
      // aurora: 1 TB average (single sample), fth: 500 GB average (single sample) → 1.5 TB
      expect(record.averageStorageBytesUsed).toBe(1_500_000_000_000);
    });

    it('both regions with misaligned series: storage average is the carry-forward merge, not the sum of per-region means', async () => {
      const bothPayload: UsageReportingWorkerPayload = {
        ...basePayload,
        subscriptionStatus: 'active',
      };
      mockFthIsTenantReady.mockReturnValue('fth-client-9');

      const t0 = '2024-01-01T00:00:00Z';
      const t1 = '2024-01-01T01:00:00Z';
      mockGetTenantUsageMetrics.mockImplementation((tenantId: string) => {
        if (tenantId === 'aurora-tenant-123') {
          // Steady at 2000 across the whole period.
          return Promise.resolve({
            storage: [
              { timestamp: t0, bytesUsed: 2000 },
              { timestamp: t1, bytesUsed: 2000 },
            ],
            egress: [],
          });
        }
        // fth-client-9: newly provisioned, only reports at t1.
        return Promise.resolve({
          storage: [{ timestamp: t1, bytesUsed: 4000 }],
          egress: [],
        });
      });

      await handler(bothPayload);

      const putCalls = ddbMock.commandCalls(PutItemCommand);
      const record = unmarshall(putCalls[0].args[0].input.Item!);

      // Carry-forward merge: t0 = 2000 + 0, t1 = 2000 + 4000 → avg (2000 + 6000) / 2 = 4000.
      // Summing per-region means would have wrongly billed 2000 + 4000 = 6000.
      expect(record.averageStorageBytesUsed).toBe(4000);
    });

    it('no ready tenant in any region: returns without reporting or writing an audit', async () => {
      mockAuroraIsTenantReady.mockReturnValue(null);
      mockFthIsTenantReady.mockReturnValue(null);

      await expect(handler(basePayload)).resolves.toBeUndefined();

      expect(mockGetTenantUsageMetrics).not.toHaveBeenCalled();
      expect(mockMeterEventsCreate).not.toHaveBeenCalled();
      expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    });
  });
});
