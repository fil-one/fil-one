import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sstResourceMock } from '../test/sst-resource-mock.ts';

const mockStripeClient = vi.fn(() => ({
  customers: { retrieve: vi.fn() },
}));

vi.mock('sst', () => sstResourceMock());
vi.mock('../lib/stripe-client.ts', () => ({
  getContractConversionStripeClient: () => mockStripeClient(),
  isStripeResourceMissing: () => false,
}));

import { readFreshClock } from '../lib/contract-conversion-clock.ts';
import { handler, handlerDependencies } from './convert-contract.ts';

const dynamo = mockClient(DynamoDBClient);

describe('convert-contract handler', () => {
  beforeEach(() => {
    dynamo.reset();
    mockStripeClient.mockClear();
    process.env.BILLING_TABLE_NAME = 'BillingTable';
    process.env.USER_INFO_TABLE_NAME = 'UserInfoTable';
    process.env.STRIPE_METER_EVENT_NAME = 'gb_month_meter';
    process.env.CONTRACT_CONVERSION_APPLY_ENABLED = 'false';
    process.env.CONTRACT_CONVERSION_ALLOWLIST = '';
  });

  it('refuses an unknown field before constructing the Stripe client', async () => {
    const result = await handler({ action: 'preview', orgId: 'any-org', unexpected: true });
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_input',
      message: 'Unknown field: unexpected.',
      reasons: [{ code: 'invalid_input', message: 'Unknown field: unexpected.' }],
    });
    expect(mockStripeClient.mock.calls).toStrictEqual([]);
  });

  it('refuses apply while the switch is off', async () => {
    const result = await handler({
      action: 'apply',
      orgId: 'any-org',
      backendConversionId: 'cc_any',
      backendPreviewHash: 'a'.repeat(64),
      requester: { id: 'requester-1' },
      approver: { id: 'approver-1' },
      attempt: 1,
    });
    expect(result).toMatchObject({ ok: false, code: 'apply_disabled' });
  });

  it('reads a fresh clock from the handler dependencies', () => {
    expect(handlerDependencies().clock).toBe(readFreshClock);
  });

  it('returns status through real dependencies when AWS passes a Lambda context', async () => {
    dynamo.on(GetItemCommand).resolves({
      Item: marshall({
        pk: 'ORG#any-org',
        sk: 'CONTRACT_CONVERSION#cc_any',
        orgId: 'any-org',
        conversionId: 'cc_any',
        state: 'previewed',
        attempt: 1,
        completedSteps: [],
        anythingWritten: false,
        safeToClose: true,
        outcomeUncertain: false,
        version: 1,
        previewHash: 'ab',
        previewExpiresAt: '2099-01-01T00:00:00.000Z',
        requesterId: 'requester-1',
        material: {
          card: { held: false },
          extras: { firstPeriod: 'stub' },
          charges: {
            firstInvoiceKind: 'stub',
            termYears: 1,
            termEndAt: '2028-01-01T00:00:00.000Z',
            renewalNoticeAt: '2027-10-03T00:00:00.000Z',
          },
          snapshot: { storedStripeCustomerId: 'cus_any' },
        },
      }),
    });
    const result = await handler(
      { action: 'status', orgId: 'any-org', backendConversionId: 'cc_any' },
      { awsRequestId: 'req-any', getRemainingTimeInMillis: () => 1000 },
    );
    expect(result).toMatchObject({
      ok: true,
      action: 'status',
      state: 'previewed',
      invoiceHeld: false,
      awaitingCycle: false,
      holdSnapshot: null,
      pendingReviewDigest: null,
    });
    expect(mockStripeClient.mock.calls).toStrictEqual([]);
  });

  it('returns conversion_unconfigured when a required secret is unset', async () => {
    const { Resource } = await import('sst');
    const secret = Resource.ContractConversionStripeKey as { value: string };
    const previous = secret.value;
    secret.value = 'unset';
    try {
      const result = await handler(
        { action: 'status', orgId: 'any-org', backendConversionId: 'cc_any' },
        { awsRequestId: 'req-any' },
      );
      expect(result).toMatchObject({ ok: false, code: 'conversion_unconfigured' });
    } finally {
      secret.value = previous;
    }
  });
});
