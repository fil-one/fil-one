import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sstResourceMock } from '../test/sst-resource-mock.ts';

const mockRetrieve = vi.fn();
const mockUpdate = vi.fn();

vi.mock('sst', () => sstResourceMock());
vi.mock('../lib/stripe-client.ts', () => ({
  getStripeClient: () => ({ subscriptions: { retrieve: mockRetrieve, update: mockUpdate } }),
}));

const ddbMock = mockClient(DynamoDBClient);

import { handler } from './change-trial-limits.ts';

const DAY_SECONDS = 24 * 60 * 60;
const GRACE_DAYS = 7;
const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');
const CURRENT_TRIAL_END = '2026-06-15T00:00:00.000Z';
const NAMED_TRIAL_END = '2026-07-15T00:00:00.000Z';
const ACCOUNT_ID = 'any-org';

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

describe('change-trial-limits handler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    ddbMock.reset();
    mockRetrieve.mockReset();
    mockUpdate.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    let billing = billingItem();
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        return { Item: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'PROFILE' } } };
      }
      return { Item: billing };
    });
    ddbMock.on(UpdateItemCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues ?? {};
      billing = {
        ...billing,
        ...(values[':trialEndsAt']?.S ? { trialEndsAt: { S: values[':trialEndsAt'].S } } : {}),
        ...(values[':storage']?.N ? { trialStorageLimitBytes: { N: values[':storage'].N } } : {}),
        ...(values[':egress']?.N ? { trialEgressLimitBytes: { N: values[':egress'].N } } : {}),
      };
      return {};
    });
    ddbMock.on(PutItemCommand).resolves({});
    mockRetrieve.mockResolvedValue({
      status: 'trialing',
      trial_end: stripeTrialEndUnix(CURRENT_TRIAL_END),
    });
    mockUpdate.mockResolvedValue({});
  });

  it('previews the grace-adjusted Stripe date and writes nothing', async () => {
    const result = await handler(event({ action: 'preview' }));

    expect(result).toMatchObject({
      applied: false,
      before: { trialEndsAt: CURRENT_TRIAL_END },
      after: {
        trialEndsAt: NAMED_TRIAL_END,
        stripeTrialEnd: new Date(stripeTrialEndUnix(NAMED_TRIAL_END) * 1000).toISOString(),
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('applies the user-facing trial end plus 7 days on Stripe, and the cap attributes on the row', async () => {
    const storageCapBytes = 4 * 1_000_000_000_000;
    const egressCapBytes = 8 * 1_000_000_000_000;

    const result = await handler(
      event({
        changes: { trialEnd: NAMED_TRIAL_END, storageCapBytes, egressCapBytes },
      }),
    );

    expect(result).toMatchObject({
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
    const update = ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input;
    expect(update?.ExpressionAttributeValues).toMatchObject({
      ':trialEndsAt': { S: NAMED_TRIAL_END },
      ':storage': { N: String(storageCapBytes) },
      ':egress': { N: String(egressCapBytes) },
    });
    expect(update?.UpdateExpression).toContain('trialStorageLimitBytes = :storage');
    expect(update?.UpdateExpression).toContain('trialEgressLimitBytes = :egress');
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(1);
  });

  it('rejects an action other than preview or apply before it reads the account', async () => {
    await expect(handler(event({ action: 'commit' }))).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'invalid_input',
    });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('rejects a change named with the billing attribute instead of storageCapBytes', async () => {
    await expect(handler(event({ changes: { trialStorageLimitBytes: 10 } }))).rejects.toMatchObject(
      { name: 'TrialChangeRefused', code: 'invalid_input' },
    );
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses a manually billed org', async () => {
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        return { Item: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'PROFILE' } } };
      }
      return { Item: billingItem('manual') };
    });

    await expect(handler(event())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'manual_billing',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
