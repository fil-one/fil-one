import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    UserInfoTable: { name: 'UserInfoTable' },
  },
}));

import {
  extendTrial,
  MAX_TRIAL_CAP_BYTES,
  MAX_TRIAL_EXTENSION_DAYS,
  type ExtendTrialDeps,
  type ExtendTrialRequest,
} from './extend-trial.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;
const GRACE_DAYS = 7;

const NOW = '2026-06-01T00:00:00.000Z';
const CURRENT_TRIAL_END = '2026-06-15T00:00:00.000Z';
const EXTENDED_TRIAL_END = '2026-07-15T00:00:00.000Z';
const ACCOUNT_ID = 'any-org';
const SUBSCRIPTION_ID = 'sub_any';

const ddbMock = mockClient(DynamoDBClient);

const mockRetrieve = vi.fn();
const mockUpdate = vi.fn();

function plusDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString();
}

/** Stripe's trial_end for a user-facing trial end: that instant plus the 7-day grace. */
function stripeTrialEndUnix(userFacingIso: string): number {
  return Math.floor(Date.parse(userFacingIso) / 1000) + GRACE_DAYS * DAY_SECONDS;
}

function stripeTrialEndIso(userFacingIso: string): string {
  return new Date(stripeTrialEndUnix(userFacingIso) * 1000).toISOString();
}

function request(overrides: Partial<ExtendTrialRequest> = {}): ExtendTrialRequest {
  return {
    accountId: ACCOUNT_ID,
    actor: { id: 'any-operator', email: 'ops@example.com' },
    reason: 'the customer asked for more time',
    dryRun: false,
    extendDays: 30,
    ...overrides,
  };
}

type DynamoItem = Record<string, AttributeValue>;

function billingItem(overrides: DynamoItem = {}): DynamoItem {
  return {
    pk: { S: `ORG#${ACCOUNT_ID}` },
    sk: { S: 'SUBSCRIPTION' },
    orgId: { S: ACCOUNT_ID },
    subscriptionStatus: { S: 'trialing' },
    subscriptionId: { S: SUBSCRIPTION_ID },
    trialEndsAt: { S: CURRENT_TRIAL_END },
    ...overrides,
  };
}

function profileItem(overrides: DynamoItem = {}): DynamoItem {
  return {
    pk: { S: `ORG#${ACCOUNT_ID}` },
    sk: { S: 'PROFILE' },
    ...overrides,
  };
}

function deps(): ExtendTrialDeps {
  return {
    stripe: { subscriptions: { retrieve: mockRetrieve, update: mockUpdate } },
    dynamo: new DynamoDBClient({}),
    billingTableName: 'BillingTable',
    userInfoTableName: 'UserInfoTable',
    now: () => new Date(NOW),
  };
}

function installAccount(options?: {
  billing?: ReturnType<typeof billingItem>;
  profileReads?: Array<ReturnType<typeof profileItem> | undefined>;
  stripeTrialEnd?: number | null;
  stripeStatus?: string;
}) {
  const profiles = options?.profileReads ?? [profileItem()];
  let profileRead = 0;
  // The mock has no store of its own. A later read returns what the update wrote,
  // which is what a consistent read after a successful UpdateItem returns.
  let billing: DynamoItem = options?.billing ?? billingItem();
  ddbMock.on(GetItemCommand).callsFake((input) => {
    if (input.TableName === 'UserInfoTable') {
      const item = profiles[Math.min(profileRead, profiles.length - 1)];
      profileRead += 1;
      return { Item: item };
    }
    return { Item: billing };
  });
  mockRetrieve.mockResolvedValue({
    status: options?.stripeStatus ?? 'trialing',
    trial_end:
      options && 'stripeTrialEnd' in options
        ? options.stripeTrialEnd
        : stripeTrialEndUnix(CURRENT_TRIAL_END),
  });
  mockUpdate.mockResolvedValue({});
  ddbMock.on(UpdateItemCommand).callsFake((input) => {
    const values = input.ExpressionAttributeValues ?? {};
    if (values[':trialEndsAt']?.S)
      billing = { ...billing, trialEndsAt: { S: values[':trialEndsAt'].S } };
    if (values[':storage']?.N) {
      billing = { ...billing, trialStorageLimitBytes: { N: values[':storage'].N } };
    }
    if (values[':egress']?.N) {
      billing = { ...billing, trialEgressLimitBytes: { N: values[':egress'].N } };
    }
    return {};
  });
  ddbMock.on(PutItemCommand).resolves({});
}

describe('extendTrial', () => {
  beforeEach(() => {
    ddbMock.reset();
    mockRetrieve.mockReset();
    mockUpdate.mockReset();
    installAccount();
  });

  it('does not write when dryRun is omitted', async () => {
    const { dryRun: _dryRun, ...withoutDryRun } = request();

    const result = await extendTrial(withoutDryRun, deps());

    expect(result).toMatchObject({
      applied: false,
      before: {
        subscriptionStatus: 'trialing',
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
      },
      after: {
        subscriptionStatus: 'trialing',
        trialEndsAt: EXTENDED_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(EXTENDED_TRIAL_END),
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('does not write when dryRun is true', async () => {
    const result = await extendTrial(request({ dryRun: true }), deps());

    expect(result.applied).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('sets Stripe trial_end to the user-facing trial end plus 7 days, with no proration', async () => {
    await extendTrial(request(), deps());

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0]?.[0]).toBe(SUBSCRIPTION_ID);
    expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({
      trial_end: stripeTrialEndUnix(EXTENDED_TRIAL_END),
      proration_behavior: 'none',
    });
  });

  it('stores the user-facing trial end on the billing row, not the grace-extended Stripe date', async () => {
    await extendTrial(request(), deps());

    const update = ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input;
    expect(update).toMatchObject({
      TableName: 'BillingTable',
      Key: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'SUBSCRIPTION' } },
      ExpressionAttributeValues: {
        ':trialEndsAt': { S: EXTENDED_TRIAL_END },
        ':trialing': { S: 'trialing' },
        ':currentTrialEndsAt': { S: CURRENT_TRIAL_END },
      },
    });
    expect(update?.UpdateExpression).toContain('trialEndsAt = :trialEndsAt');
    expect(update?.ConditionExpression).toContain('subscriptionStatus = :trialing');
    expect(update?.ConditionExpression).toContain('attribute_not_exists(deletedAt)');
    expect(update?.ExpressionAttributeValues?.[':trialEndsAt']?.S).not.toBe(
      stripeTrialEndIso(EXTENDED_TRIAL_END),
    );
  });

  it('repairs a Stripe trial_end that omitted the 7-day grace without moving the user-facing date', async () => {
    // The bug: Stripe's trial_end was set to the user-facing date itself.
    installAccount({ stripeTrialEnd: Math.floor(Date.parse(CURRENT_TRIAL_END) / 1000) });

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: CURRENT_TRIAL_END }),
      deps(),
    );

    expect(result).toMatchObject({
      applied: true,
      before: { trialEndsAt: CURRENT_TRIAL_END, stripeTrialEnd: CURRENT_TRIAL_END },
      after: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
      },
    });
    expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({
      trial_end: stripeTrialEndUnix(CURRENT_TRIAL_END),
      proration_behavior: 'none',
    });
  });

  it('extends the stored trial end by extendDays', async () => {
    const result = await extendTrial(request({ extendDays: 30 }), deps());

    expect(result.after.trialEndsAt).toBe(plusDays(CURRENT_TRIAL_END, 30));
  });

  it('sets the trial end to the timestamp the caller named', async () => {
    const named = '2026-07-01T00:00:00.000Z';

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: named }),
      deps(),
    );

    expect(result.after).toMatchObject({
      trialEndsAt: named,
      stripeTrialEnd: stripeTrialEndIso(named),
    });
  });

  it('refuses when the reason is blank and writes nothing', async () => {
    await expect(extendTrial(request({ reason: '   ' }), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'reason_required',
    });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when no actor id is given', async () => {
    await expect(extendTrial(request({ actor: { id: '  ' } }), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'actor_required',
    });
  });

  it('refuses when newTrialEnd and extendDays are both set', async () => {
    await expect(
      extendTrial(request({ extendDays: 10, newTrialEnd: EXTENDED_TRIAL_END }), deps()),
    ).rejects.toMatchObject({ name: 'TrialChangeRefused', code: 'trial_end_conflict' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it.each([
    ['active', 'not_trialing'],
    ['past_due', 'not_trialing'],
    ['grace_period', 'not_trialing'],
    ['canceled', 'canceled'],
    ['manual', 'manual_billing'],
  ] as const)('refuses a %s billing row with %s and does not call Stripe', async (status, code) => {
    installAccount({ billing: billingItem({ subscriptionStatus: { S: status } }) });

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code,
    });
    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a deleting org before it calls Stripe', async () => {
    installAccount({ profileReads: [profileItem({ deleting: { BOOL: true } })] });

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'deleting',
    });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when Stripe reports the subscription canceled', async () => {
    installAccount({ stripeStatus: 'canceled' });

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'canceled',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses when Stripe reports a status other than trialing', async () => {
    installAccount({ stripeStatus: 'active' });

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'stripe_not_trialing',
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a trial end earlier than the current one', async () => {
    await expect(
      extendTrial(
        request({ extendDays: undefined, newTrialEnd: '2026-06-10T00:00:00.000Z' }),
        deps(),
      ),
    ).rejects.toMatchObject({ name: 'TrialChangeRefused', code: 'would_shorten' });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it(`refuses a trial end more than ${MAX_TRIAL_EXTENSION_DAYS} days from now`, async () => {
    const tooLate = plusDays(NOW, MAX_TRIAL_EXTENSION_DAYS + 1);

    await expect(
      extendTrial(request({ extendDays: undefined, newTrialEnd: tooLate }), deps()),
    ).rejects.toMatchObject({ name: 'TrialChangeRefused', code: 'extension_too_long' });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it(`accepts a trial end exactly ${MAX_TRIAL_EXTENSION_DAYS} days from now`, async () => {
    const atCap = plusDays(NOW, MAX_TRIAL_EXTENSION_DAYS);

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: atCap }),
      deps(),
    );

    expect(result.after.trialEndsAt).toBe(atCap);
    expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ trial_end: stripeTrialEndUnix(atCap) });
  });

  it('does not call Stripe or write when the requested state is already stored', async () => {
    installAccount({
      billing: billingItem({ trialEndsAt: { S: EXTENDED_TRIAL_END } }),
      stripeTrialEnd: stripeTrialEndUnix(EXTENDED_TRIAL_END),
    });

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: EXTENDED_TRIAL_END }),
      deps(),
    );

    expect(result).toMatchObject({
      applied: false,
      before: {
        trialEndsAt: EXTENDED_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(EXTENDED_TRIAL_END),
      },
      after: {
        trialEndsAt: EXTENDED_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(EXTENDED_TRIAL_END),
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('updates Stripe, then the billing row, re-checks the lock, then writes an audit record', async () => {
    const order: string[] = [];
    mockRetrieve.mockImplementation(async () => {
      order.push('stripe.retrieve');
      return { status: 'trialing', trial_end: stripeTrialEndUnix(CURRENT_TRIAL_END) };
    });
    mockUpdate.mockImplementation(async () => {
      order.push('stripe.update');
      return {};
    });
    let billingReads = 0;
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        order.push('read.profile');
        return { Item: profileItem() };
      }
      billingReads += 1;
      order.push('read.billing');
      // The second read is the lock re-check, after the update has landed.
      return {
        Item: billingItem(billingReads > 1 ? { trialEndsAt: { S: EXTENDED_TRIAL_END } } : {}),
      };
    });
    ddbMock.on(UpdateItemCommand).callsFake(() => {
      order.push('billing.update');
      return {};
    });
    ddbMock.on(PutItemCommand).callsFake(() => {
      order.push('audit.write');
      return {};
    });

    const result = await extendTrial(request(), deps());

    expect(result.applied).toBe(true);
    expect(order).toStrictEqual([
      'read.billing',
      'read.profile',
      'stripe.retrieve',
      'stripe.update',
      'billing.update',
      'read.profile',
      'read.billing',
      'audit.write',
    ]);
  });

  it('writes an audit record of the actor, the reason, and the before and after dates', async () => {
    await extendTrial(request(), deps());

    const item = unmarshall(ddbMock.commandCalls(PutItemCommand)[0]!.args[0].input.Item!);
    expect(item).toMatchObject({
      pk: `ORG#${ACCOUNT_ID}`,
      orgId: ACCOUNT_ID,
      actorId: 'any-operator',
      actorEmail: 'ops@example.com',
      reason: 'the customer asked for more time',
      before: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
      },
      after: {
        trialEndsAt: EXTENDED_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(EXTENDED_TRIAL_END),
      },
    });
    expect(item.sk).toMatch(/^TRIAL_CHANGE#/);
  });

  it('does not write an audit record when the org is deleting after the billing update', async () => {
    installAccount({ profileReads: [profileItem(), profileItem({ deleting: { BOOL: true } })] });

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'lock_lost',
    });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('does not write an audit record when the billing condition rejects the update', async () => {
    ddbMock
      .on(UpdateItemCommand)
      .rejects(new ConditionalCheckFailedException({ message: 'changed', $metadata: {} }));

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TrialChangeRefused',
      code: 'lock_lost',
    });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it('writes trialStorageLimitBytes and trialEgressLimitBytes and leaves Stripe unchanged', async () => {
    const result = await extendTrial(
      request({
        extendDays: undefined,
        storageCapBytes: 5 * 1_000_000_000_000,
        egressCapBytes: 9 * 1_000_000_000_000,
      }),
      deps(),
    );

    expect(result).toMatchObject({
      applied: true,
      before: { trialEndsAt: CURRENT_TRIAL_END },
      after: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
        trialStorageLimitBytes: 5 * 1_000_000_000_000,
        trialEgressLimitBytes: 9 * 1_000_000_000_000,
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    const update = ddbMock.commandCalls(UpdateItemCommand)[0]?.args[0].input;
    expect(update?.UpdateExpression).toContain('trialStorageLimitBytes = :storage');
    expect(update?.UpdateExpression).toContain('trialEgressLimitBytes = :egress');
    expect(update?.ExpressionAttributeValues).toMatchObject({
      ':storage': { N: String(5 * 1_000_000_000_000) },
      ':egress': { N: String(9 * 1_000_000_000_000) },
    });
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['above 100 TB', MAX_TRIAL_CAP_BYTES + 1],
  ])('refuses a %s storage cap', async (_label, storageCapBytes) => {
    await expect(
      extendTrial(request({ extendDays: undefined, storageCapBytes }), deps()),
    ).rejects.toMatchObject({ name: 'TrialChangeRefused', code: 'cap_out_of_bounds' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('accepts a cap of 1 byte and a cap of 100 TB', async () => {
    const result = await extendTrial(
      request({
        extendDays: undefined,
        storageCapBytes: 1,
        egressCapBytes: MAX_TRIAL_CAP_BYTES,
      }),
      deps(),
    );

    expect(result.after).toMatchObject({
      trialStorageLimitBytes: 1,
      trialEgressLimitBytes: MAX_TRIAL_CAP_BYTES,
    });
  });
});
