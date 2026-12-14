import {
  DynamoDBClient,
  GetItemCommand,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sstResourceMock } from '../test/sst-resource-mock.ts';

const mockRetrieve = vi.fn();
const mockUpdate = vi.fn();
const mockStripeClient = vi.fn(() => ({
  subscriptions: { retrieve: mockRetrieve, update: mockUpdate },
}));

vi.mock('sst', () => sstResourceMock());
vi.mock('../lib/stripe-client.ts', () => ({
  getTrialChangeStripeClient: () => mockStripeClient(),
}));

const ddbMock = mockClient(DynamoDBClient);

import { handler } from './change-trial-limits.ts';

const DAY_SECONDS = 24 * 60 * 60;
const GRACE_DAYS = 7;
const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');
const CURRENT_TRIAL_END = '2026-06-15T00:00:00.000Z';
const NAMED_TRIAL_END = '2026-07-15T00:00:00.000Z';
const ACCOUNT_ID = 'any-org';
const ONE_GB = 1_000_000_000;

function stripeTrialEndUnix(userFacingIso: string): number {
  return Math.floor(Date.parse(userFacingIso) / 1000) + GRACE_DAYS * DAY_SECONDS;
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    action: 'apply',
    accountId: ACCOUNT_ID,
    changes: { trialEnd: NAMED_TRIAL_END },
    actor: { id: 'any-operator', email: 'ops@example.com' },
    reason: 'the customer asked for more time',
    ...overrides,
  };
}

function billingItem(status = 'trialing') {
  return {
    pk: { S: `ORG#${ACCOUNT_ID}` },
    sk: { S: 'SUBSCRIPTION' },
    subscriptionStatus: { S: status },
    subscriptionId: { S: 'sub_any' },
    trialEndsAt: { S: CURRENT_TRIAL_END },
  };
}

const context = { awsRequestId: 'any-request' };

describe('change-trial-limits handler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    ddbMock.reset();
    mockRetrieve.mockReset();
    mockUpdate.mockReset();
    mockStripeClient.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    process.env.BILLING_TABLE_NAME = 'BillingTable';
    process.env.USER_INFO_TABLE_NAME = 'UserInfoTable';

    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        return { Item: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'PROFILE' } } };
      }
      return { Item: billingItem() };
    });
    ddbMock.on(TransactWriteItemsCommand).resolves({});
    mockRetrieve.mockResolvedValue({
      status: 'trialing',
      trial_end: stripeTrialEndUnix(CURRENT_TRIAL_END),
      cancel_at_period_end: false,
    });
    mockUpdate.mockImplementation(async (_id: string, params: { trial_end: number }) => ({
      trial_end: params.trial_end,
    }));
  });

  it('previews the grace-adjusted Stripe date and writes nothing', async () => {
    const result = await handler(event({ action: 'preview' }), context);

    expect(result).toMatchObject({
      ok: true,
      applied: false,
      before: { trialEndsAt: CURRENT_TRIAL_END },
      after: {
        trialEndsAt: NAMED_TRIAL_END,
        stripeTrialEnd: new Date(stripeTrialEndUnix(NAMED_TRIAL_END) * 1000).toISOString(),
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('applies the user-facing trial end plus 7 days on Stripe, and the cap attributes on the row', async () => {
    const storageCapBytes = 4 * ONE_GB;
    const egressCapBytes = 8 * ONE_GB;

    const result = await handler(
      event({ changes: { trialEnd: NAMED_TRIAL_END, storageCapBytes, egressCapBytes } }),
      context,
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      after: {
        trialEndsAt: NAMED_TRIAL_END,
        trialStorageLimitBytes: storageCapBytes,
        trialEgressLimitBytes: egressCapBytes,
      },
    });
    expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({
      trial_end: stripeTrialEndUnix(NAMED_TRIAL_END),
      proration_behavior: 'none',
    });
    expect(mockUpdate.mock.calls[0]?.[2]).toStrictEqual({
      idempotencyKey: 'extend-trial-any-request',
    });
    const update = ddbMock
      .commandCalls(TransactWriteItemsCommand)[0]
      ?.args[0].input.TransactItems?.find((item) => item.Update)?.Update;
    expect(update?.ExpressionAttributeValues).toStrictEqual({
      ':trialing': { S: 'trialing' },
      ':subscriptionId': { S: expect.any(String) },
      ':now': { S: expect.any(String) },
      ':storage': { N: String(storageCapBytes) },
      ':egress': { N: String(egressCapBytes) },
    });
    const put = ddbMock
      .commandCalls(TransactWriteItemsCommand)[0]
      ?.args[0].input.TransactItems?.find((item) => item.Put)?.Put;
    expect(unmarshall(put!.Item!)).toMatchObject({
      requestId: 'any-request',
      actorId: 'any-operator',
    });
  });

  it('rejects an action other than preview, apply, or getTrialInfo before it reads the account', async () => {
    const result = await handler(event({ action: 'commit' }), context);

    expect(result).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('rejects a field other than action, account, changes, actor, and reason', async () => {
    const result = await handler(event({ requestId: 'caller-supplied' }), context);

    expect(result).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('rejects a change named with the billing attribute instead of storageCapBytes', async () => {
    const result = await handler(event({ changes: { trialStorageLimitBytes: 10 } }), context);

    expect(result).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('clears a cap when the change is null', async () => {
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        return { Item: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'PROFILE' } } };
      }
      return {
        Item: { ...billingItem(), trialStorageLimitBytes: { N: String(4 * ONE_GB) } },
      };
    });

    const result = await handler(event({ changes: { storageCapBytes: null } }), context);

    expect(result).toMatchObject({ ok: true, applied: true });
    const update = ddbMock
      .commandCalls(TransactWriteItemsCommand)[0]
      ?.args[0].input.TransactItems?.find((item) => item.Update)?.Update;
    expect(update?.UpdateExpression).toContain('REMOVE trialStorageLimitBytes');
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a manually billed org', async () => {
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        return { Item: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'PROFILE' } } };
      }
      return { Item: billingItem('manual') };
    });

    const result = await handler(event(), context);

    expect(result).toMatchObject({ ok: false, code: 'manual_billing' });
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('getTrialInfo', () => {
  const ORG_ID = 'any-org';
  const TRIAL_END = '2026-06-15T00:00:00.000Z';
  const STORAGE_CAP = 4_000_000_000;

  beforeEach(() => {
    ddbMock.reset();
    mockRetrieve.mockReset();
    mockUpdate.mockReset();
    mockStripeClient.mockClear();
    process.env.BILLING_TABLE_NAME = 'BillingTable';
    process.env.USER_INFO_TABLE_NAME = 'UserInfoTable';
  });

  function infoEvent(orgId: unknown = ` ${ORG_ID} `) {
    return { action: 'getTrialInfo', orgId };
  }

  function subscriptionItem(attributes: Record<string, { S: string } | { N: string }> = {}) {
    return {
      pk: { S: `ORG#${ORG_ID}` },
      sk: { S: 'SUBSCRIPTION' },
      ...attributes,
    };
  }

  it('returns the stored trial end and raw caps for the org', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: subscriptionItem({
        trialEndsAt: { S: TRIAL_END },
        trialStorageLimitBytes: { N: String(STORAGE_CAP) },
        trialEgressLimitBytes: { N: '0' },
      }),
    });

    const result = await handler(infoEvent(), context);

    expect(result).toStrictEqual({
      orgId: ORG_ID,
      trialEndsAt: TRIAL_END,
      trialStorageLimitBytes: STORAGE_CAP,
      trialEgressLimitBytes: 0,
      found: true,
    });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(GetItemCommand)[0]?.args[0].input).toMatchObject({
      TableName: 'BillingTable',
      Key: { pk: { S: `ORG#${ORG_ID}` }, sk: { S: 'SUBSCRIPTION' } },
    });
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(mockStripeClient).not.toHaveBeenCalled();
    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('returns found false when the org has no subscription row', async () => {
    ddbMock.on(GetItemCommand).resolves({});

    const result = await handler(infoEvent(ORG_ID), context);

    expect(result).toStrictEqual({
      orgId: ORG_ID,
      trialEndsAt: null,
      trialStorageLimitBytes: null,
      trialEgressLimitBytes: null,
      found: false,
    });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(mockStripeClient).not.toHaveBeenCalled();
  });

  it('returns a null trial end when the row does not store one', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: subscriptionItem({
        trialStorageLimitBytes: { N: String(STORAGE_CAP) },
      }),
    });

    const result = await handler(infoEvent(ORG_ID), context);

    expect(result).toStrictEqual({
      orgId: ORG_ID,
      trialEndsAt: null,
      trialStorageLimitBytes: STORAGE_CAP,
      trialEgressLimitBytes: null,
      found: true,
    });
  });

  it.each([
    ['blank', '  ', 'account_required', 'An account id is required.'],
    ['containing a hash', 'any#org', 'account_required', 'An account id is required.'],
    ['not a string', 4, 'invalid_input', 'orgId must be a string.'],
  ])('refuses an org id that is %s before it reads', async (_label, orgId, code, message) => {
    ddbMock.on(GetItemCommand).resolves({
      Item: subscriptionItem({ trialEndsAt: { S: TRIAL_END } }),
    });

    const result = await handler(infoEvent(orgId), context);

    expect(result).toMatchObject({ ok: false, code, message });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(mockStripeClient).not.toHaveBeenCalled();
  });
});
