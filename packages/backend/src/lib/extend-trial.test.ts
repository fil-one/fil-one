import {
  DynamoDBClient,
  GetItemCommand,
  TransactionCanceledException,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  extendTrial,
  MAX_TRIAL_CAP_BYTES,
  MAX_TRIAL_EXTENSION_DAYS,
  MIN_TRIAL_CAP_BYTES,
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
const REQUEST_ID = 'any-request';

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
    requestId: REQUEST_ID,
    dryRun: false,
    extendDays: 30,
    ...overrides,
  };
}

type DynamoItem = Record<string, import('@aws-sdk/client-dynamodb').AttributeValue>;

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
  billing?: DynamoItem | undefined;
  profile?: DynamoItem | undefined;
  stripeTrialEnd?: number | null;
  stripeStatus?: string;
  cancelAtPeriodEnd?: boolean;
}) {
  const billing = options && 'billing' in options ? options.billing : billingItem();
  const profile = options && 'profile' in options ? options.profile : profileItem();
  ddbMock.on(GetItemCommand).callsFake((input) => {
    if (input.TableName === 'UserInfoTable') return { Item: profile };
    return { Item: billing };
  });
  mockRetrieve.mockResolvedValue({
    status: options?.stripeStatus ?? 'trialing',
    trial_end:
      options && 'stripeTrialEnd' in options
        ? options.stripeTrialEnd
        : stripeTrialEndUnix(CURRENT_TRIAL_END),
    cancel_at_period_end: options?.cancelAtPeriodEnd ?? false,
  });
  mockUpdate.mockImplementation(async (_id: string, params: { trial_end: number }) => ({
    trial_end: params.trial_end,
  }));
  ddbMock.on(TransactWriteItemsCommand).resolves({});
}

function transactItems() {
  return ddbMock.commandCalls(TransactWriteItemsCommand)[0]?.args[0].input.TransactItems ?? [];
}

function billingUpdate() {
  return transactItems().find((item) => item.Update)?.Update;
}

function auditItem() {
  const put = transactItems().find((item) => item.Put)?.Put;
  return put?.Item ? unmarshall(put.Item) : undefined;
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
      ok: true,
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
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('does not write when dryRun is true', async () => {
    const result = await extendTrial(request({ dryRun: true }), deps());

    expect(result).toMatchObject({ ok: true, applied: false });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('sets Stripe trial_end to the user-facing trial end plus 7 days, with no proration', async () => {
    await extendTrial(request(), deps());

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0]?.[0]).toBe(SUBSCRIPTION_ID);
    expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({
      trial_end: stripeTrialEndUnix(EXTENDED_TRIAL_END),
      proration_behavior: 'none',
    });
    expect(mockUpdate.mock.calls[0]?.[2]).toStrictEqual({
      idempotencyKey: `extend-trial-${REQUEST_ID}`,
    });
  });

  it('uses a different Stripe idempotency key for each request id', async () => {
    await extendTrial(request({ requestId: 'attempt-a' }), deps());
    await extendTrial(request({ requestId: 'attempt-b' }), deps());

    expect(mockUpdate.mock.calls.map((call) => call[2])).toStrictEqual([
      { idempotencyKey: 'extend-trial-attempt-a' },
      { idempotencyKey: 'extend-trial-attempt-b' },
    ]);
  });

  it('stores the user-facing trial end on the billing row, not the grace-extended Stripe date', async () => {
    await extendTrial(request(), deps());

    expect(billingUpdate()).toMatchObject({
      TableName: 'BillingTable',
      Key: { pk: { S: `ORG#${ACCOUNT_ID}` }, sk: { S: 'SUBSCRIPTION' } },
      ExpressionAttributeValues: {
        ':trialEndsAt': { S: EXTENDED_TRIAL_END },
        ':trialing': { S: 'trialing' },
        ':subscriptionId': { S: SUBSCRIPTION_ID },
        ':currentTrialEndsAt': { S: CURRENT_TRIAL_END },
      },
    });
    expect(billingUpdate()?.UpdateExpression).toContain('trialEndsAt = :trialEndsAt');
    expect(billingUpdate()?.ConditionExpression).toContain('subscriptionStatus = :trialing');
    expect(billingUpdate()?.ConditionExpression).toContain('subscriptionId = :subscriptionId');
    expect(billingUpdate()?.ConditionExpression).toContain('attribute_not_exists(deletedAt)');
    expect(billingUpdate()?.ExpressionAttributeValues?.[':trialEndsAt']?.S).not.toBe(
      stripeTrialEndIso(EXTENDED_TRIAL_END),
    );
  });

  it('repairs a Stripe trial_end that omitted the 7-day grace without moving the user-facing date', async () => {
    installAccount({ stripeTrialEnd: Math.floor(Date.parse(CURRENT_TRIAL_END) / 1000) });

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: CURRENT_TRIAL_END }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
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

  it('refuses to pull a hand-extended Stripe trial_end earlier', async () => {
    const handExtended = stripeTrialEndUnix(plusDays(CURRENT_TRIAL_END, 60));
    installAccount({ stripeTrialEnd: handExtended });

    const result = await extendTrial(request({ extendDays: 30 }), deps());

    expect(result).toMatchObject({ ok: false, code: 'would_shorten' });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('leaves Stripe alone on a cap-only change, including when its trial_end was extended by hand', async () => {
    const handExtended = stripeTrialEndUnix(plusDays(CURRENT_TRIAL_END, 60));
    installAccount({ stripeTrialEnd: handExtended });

    const result = await extendTrial(
      request({
        extendDays: undefined,
        storageCapBytes: 5 * MIN_TRIAL_CAP_BYTES,
      }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      after: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: new Date(handExtended * 1000).toISOString(),
        trialStorageLimitBytes: 5 * MIN_TRIAL_CAP_BYTES,
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('leaves Stripe alone on a cap-only change when Stripe omitted the 7-day grace', async () => {
    installAccount({ stripeTrialEnd: Math.floor(Date.parse(CURRENT_TRIAL_END) / 1000) });

    const result = await extendTrial(
      request({ extendDays: undefined, egressCapBytes: MIN_TRIAL_CAP_BYTES }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      after: { stripeTrialEnd: CURRENT_TRIAL_END, trialEgressLimitBytes: MIN_TRIAL_CAP_BYTES },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('extends the stored trial end by extendDays', async () => {
    const result = await extendTrial(request({ extendDays: 30 }), deps());

    expect(result).toMatchObject({
      ok: true,
      after: { trialEndsAt: plusDays(CURRENT_TRIAL_END, 30) },
    });
  });

  it('sets the trial end to the timestamp the caller named', async () => {
    const named = '2026-07-01T00:00:00.000Z';

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: named }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      after: { trialEndsAt: named, stripeTrialEnd: stripeTrialEndIso(named) },
    });
  });

  it('accepts a timestamp with a numeric offset and stores it in UTC', async () => {
    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: '2026-07-01T00:00:00+00:00' }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      after: { trialEndsAt: '2026-07-01T00:00:00.000Z' },
    });
  });

  it.each([
    ['a calendar date', '2026-07-15'],
    ['a timestamp with no time zone', '2026-07-15T00:00:00'],
  ])('refuses %s', async (_label, newTrialEnd) => {
    const result = await extendTrial(request({ extendDays: undefined, newTrialEnd }), deps());

    expect(result).toMatchObject({ ok: false, code: 'invalid_trial_end' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('refuses when the reason is blank and writes nothing', async () => {
    const result = await extendTrial(request({ reason: '   ' }), deps());

    expect(result).toMatchObject({ ok: false, code: 'reason_required' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses a reason longer than 500 characters', async () => {
    const result = await extendTrial(request({ reason: 'a'.repeat(501) }), deps());

    expect(result).toMatchObject({ ok: false, code: 'reason_too_long' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('accepts a reason of 500 characters', async () => {
    const result = await extendTrial(request({ reason: 'a'.repeat(500), dryRun: true }), deps());

    expect(result).toMatchObject({ ok: true, applied: false });
  });

  it('refuses when no actor id is given', async () => {
    const result = await extendTrial(request({ actor: { id: '  ' } }), deps());

    expect(result).toMatchObject({ ok: false, code: 'actor_required' });
  });

  it('refuses when no request id is given', async () => {
    const result = await extendTrial(request({ requestId: ' ' }), deps());

    expect(result).toMatchObject({ ok: false, code: 'request_required' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it.each([
    ['blank', ''],
    ['containing a hash', 'any#org'],
  ])('refuses an account id that is %s', async (_label, accountId) => {
    const result = await extendTrial(request({ accountId }), deps());

    expect(result).toMatchObject({ ok: false, code: 'account_required' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when newTrialEnd and extendDays are both set', async () => {
    const result = await extendTrial(
      request({ extendDays: 10, newTrialEnd: EXTENDED_TRIAL_END }),
      deps(),
    );

    expect(result).toMatchObject({ ok: false, code: 'trial_end_conflict' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when nothing would change', async () => {
    const result = await extendTrial(request({ extendDays: undefined }), deps());

    expect(result).toMatchObject({ ok: false, code: 'no_change' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it.each([0, -3, 1.5])('refuses extendDays of %s', async (extendDays) => {
    const result = await extendTrial(request({ extendDays }), deps());

    expect(result).toMatchObject({ ok: false, code: 'invalid_extend_days' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it.each([
    ['active', 'not_trialing'],
    ['past_due', 'not_trialing'],
    ['grace_period', 'not_trialing'],
    ['inactive', 'not_trialing'],
    ['canceled', 'canceled'],
    ['manual', 'manual_billing'],
  ] as const)('refuses a %s billing row with %s and does not call Stripe', async (status, code) => {
    installAccount({ billing: billingItem({ subscriptionStatus: { S: status } }) });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code });
    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a billing row that is already marked deleted', async () => {
    installAccount({ billing: billingItem({ deletedAt: { S: NOW } }) });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'deleting' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when the org has no billing row', async () => {
    installAccount({ billing: undefined });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'missing_billing_row' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when the org has no profile', async () => {
    installAccount({ profile: undefined });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'missing_profile' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when the billing row has no subscription id', async () => {
    const billing = billingItem();
    delete billing.subscriptionId;
    installAccount({ billing });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'missing_subscription' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when the billing row has no trial end', async () => {
    const billing = billingItem();
    delete billing.trialEndsAt;
    installAccount({ billing });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'missing_trial_end' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses a deleting org before it calls Stripe', async () => {
    installAccount({ profile: profileItem({ deleting: { BOOL: true } }) });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'deleting' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('refuses when Stripe reports the subscription canceled', async () => {
    installAccount({ stripeStatus: 'canceled' });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'canceled' });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses when Stripe reports a status other than trialing', async () => {
    installAccount({ stripeStatus: 'active' });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'stripe_not_trialing' });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('refuses a trialing subscription that is set to cancel', async () => {
    installAccount({ cancelAtPeriodEnd: true });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'cancel_scheduled' });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('refuses a trial end earlier than the current one', async () => {
    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: '2026-06-10T00:00:00.000Z' }),
      deps(),
    );

    expect(result).toMatchObject({ ok: false, code: 'would_shorten' });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it(`refuses a trial end more than ${MAX_TRIAL_EXTENSION_DAYS} days from now`, async () => {
    const tooLate = plusDays(NOW, MAX_TRIAL_EXTENSION_DAYS + 1);

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: tooLate }),
      deps(),
    );

    expect(result).toMatchObject({ ok: false, code: 'extension_too_long' });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it(`accepts a trial end exactly ${MAX_TRIAL_EXTENSION_DAYS} days from now`, async () => {
    const atCap = plusDays(NOW, MAX_TRIAL_EXTENSION_DAYS);

    const result = await extendTrial(
      request({ extendDays: undefined, newTrialEnd: atCap }),
      deps(),
    );

    expect(result).toMatchObject({ ok: true, after: { trialEndsAt: atCap } });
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
      ok: true,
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
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('updates Stripe, then commits the billing row and the audit row together', async () => {
    const order: string[] = [];
    mockRetrieve.mockImplementation(async () => {
      order.push('stripe.retrieve');
      return { status: 'trialing', trial_end: stripeTrialEndUnix(CURRENT_TRIAL_END) };
    });
    mockUpdate.mockImplementation(async () => {
      order.push('stripe.update');
      return { trial_end: stripeTrialEndUnix(EXTENDED_TRIAL_END) };
    });
    ddbMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === 'UserInfoTable') {
        order.push('read.profile');
        return { Item: profileItem() };
      }
      order.push('read.billing');
      return { Item: billingItem() };
    });
    ddbMock.on(TransactWriteItemsCommand).callsFake(() => {
      order.push('transact');
      return {};
    });

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: true, applied: true });
    expect(order).toStrictEqual([
      'read.billing',
      'read.profile',
      'stripe.retrieve',
      'stripe.update',
      'transact',
    ]);
    expect(transactItems().map((item) => Object.keys(item)[0])).toStrictEqual([
      'ConditionCheck',
      'Update',
      'Put',
    ]);
  });

  it('writes an audit record of the actor, the request, the reason, and the before and after dates', async () => {
    await extendTrial(request(), deps());

    expect(auditItem()).toMatchObject({
      pk: `ORG#${ACCOUNT_ID}`,
      sk: `TRIAL_CHANGE#${NOW}#${REQUEST_ID}`,
      orgId: ACCOUNT_ID,
      requestId: REQUEST_ID,
      actorId: 'any-operator',
      actorEmail: 'ops@example.com',
      reason: 'the customer asked for more time',
      createdAt: NOW,
      before: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
      },
      after: {
        trialEndsAt: EXTENDED_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(EXTENDED_TRIAL_END),
      },
    });
  });

  it('refuses when Stripe returns a trial_end other than the one requested, and does not commit', async () => {
    mockUpdate.mockResolvedValue({ trial_end: stripeTrialEndUnix(EXTENDED_TRIAL_END) + 60 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'stripe_mismatch' });
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(error).toHaveBeenCalledWith(
      '[extend-trial] Stripe returned a different trial_end',
      expect.objectContaining({ accountId: ACCOUNT_ID, requestId: REQUEST_ID }),
    );
    error.mockRestore();
  });

  it('logs and refuses when the transaction loses the lock after Stripe was updated', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [
          { Code: 'ConditionalCheckFailed' },
          { Code: 'None' },
          { Code: 'None' },
        ],
      }),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await extendTrial(request(), deps());

    expect(result).toMatchObject({ ok: false, code: 'lock_lost' });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[extend-trial] billing transaction failed after Stripe was updated',
      expect.objectContaining({ accountId: ACCOUNT_ID, requestId: REQUEST_ID }),
    );
    error.mockRestore();
  });

  it('does not log a Stripe warning when a cap-only transaction loses the lock', async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [
          { Code: 'None' },
          { Code: 'ConditionalCheckFailed' },
          { Code: 'None' },
        ],
      }),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await extendTrial(
      request({ extendDays: undefined, storageCapBytes: 5 * MIN_TRIAL_CAP_BYTES }),
      deps(),
    );

    expect(result).toMatchObject({ ok: false, code: 'lock_lost' });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('rethrows a transaction failure that is not a lost lock', async () => {
    const failure = new TransactionCanceledException({
      message: 'throttled',
      $metadata: {},
      CancellationReasons: [{ Code: 'ThrottlingError' }],
    });
    ddbMock.on(TransactWriteItemsCommand).rejects(failure);

    await expect(extendTrial(request(), deps())).rejects.toMatchObject({
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ThrottlingError' }],
    });
  });

  it('rethrows a Stripe update failure and does not commit', async () => {
    mockUpdate.mockRejectedValue(new Error('stripe unavailable'));

    await expect(extendTrial(request(), deps())).rejects.toThrow('stripe unavailable');
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('writes trialStorageLimitBytes and trialEgressLimitBytes and leaves Stripe unchanged', async () => {
    const result = await extendTrial(
      request({
        extendDays: undefined,
        storageCapBytes: 5 * MIN_TRIAL_CAP_BYTES,
        egressCapBytes: 9 * MIN_TRIAL_CAP_BYTES,
      }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      before: { trialEndsAt: CURRENT_TRIAL_END },
      after: {
        trialEndsAt: CURRENT_TRIAL_END,
        stripeTrialEnd: stripeTrialEndIso(CURRENT_TRIAL_END),
        trialStorageLimitBytes: 5 * MIN_TRIAL_CAP_BYTES,
        trialEgressLimitBytes: 9 * MIN_TRIAL_CAP_BYTES,
      },
    });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(billingUpdate()?.UpdateExpression).toContain('trialStorageLimitBytes = :storage');
    expect(billingUpdate()?.UpdateExpression).toContain('trialEgressLimitBytes = :egress');
    expect(billingUpdate()?.ExpressionAttributeValues).toMatchObject({
      ':storage': { N: String(5 * MIN_TRIAL_CAP_BYTES) },
      ':egress': { N: String(9 * MIN_TRIAL_CAP_BYTES) },
    });
  });

  it('removes a stored cap when the caller clears it', async () => {
    installAccount({
      billing: billingItem({ trialStorageLimitBytes: { N: String(5 * MIN_TRIAL_CAP_BYTES) } }),
    });

    const result = await extendTrial(
      request({ extendDays: undefined, storageCapBytes: null }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      before: { trialStorageLimitBytes: 5 * MIN_TRIAL_CAP_BYTES },
    });
    expect(result).toMatchObject({ ok: true, after: { trialEndsAt: CURRENT_TRIAL_END } });
    if (result.ok) expect(result.after.trialStorageLimitBytes).toBeUndefined();
    expect(billingUpdate()?.UpdateExpression).toContain('REMOVE trialStorageLimitBytes');
    expect(billingUpdate()?.ConditionExpression).toContain(
      'trialStorageLimitBytes = :currentStorage',
    );
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['one byte', 1],
    ['fractional', 1.5],
    ['above 100 TB', MAX_TRIAL_CAP_BYTES + 1],
  ])('refuses a %s storage cap', async (_label, storageCapBytes) => {
    const result = await extendTrial(request({ extendDays: undefined, storageCapBytes }), deps());

    expect(result).toMatchObject({ ok: false, code: 'cap_out_of_bounds' });
    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(0);
  });

  it('accepts a cap of 1 GB and a cap of 100 TB', async () => {
    const result = await extendTrial(
      request({
        extendDays: undefined,
        storageCapBytes: MIN_TRIAL_CAP_BYTES,
        egressCapBytes: MAX_TRIAL_CAP_BYTES,
      }),
      deps(),
    );

    expect(result).toMatchObject({
      ok: true,
      after: {
        trialStorageLimitBytes: MIN_TRIAL_CAP_BYTES,
        trialEgressLimitBytes: MAX_TRIAL_CAP_BYTES,
      },
    });
  });
});
