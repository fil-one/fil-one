import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  TransactionCanceledException,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractSubscriptionDeps } from '@filone/backend/src/lib/contract-conversion.ts';
import { BillingMode, SubscriptionStatus } from '@filone/shared';
import { readFileSync } from 'node:fs';

import { DELETING_ORG_TENANT_MESSAGE } from './tenant-unlock.ts';

import {
  CONTRACT_FINGERPRINT_MISMATCH,
  CONTRACT_FINGERPRINT_REQUIRED,
  describeContractChange,
  describeOpenInvoices,
  findContractReplacementRefusal,
  fingerprintContractConversion,
  formatContractExecuteError,
  formatContractRunFailure,
  formatContractThrown,
  formatInvoiceAmount,
  formatStageLookupFailure,
  isDeletingOrgUnlockFailure,
  manualBillingExecuteFailure,
  planManualBilling,
  resolveStageMeterEventName,
  runContractConversion,
  runManualBillingUpdate,
  type ContractConversionResult,
  type ManualBillingPlan,
} from './manual-billing.ts';

const NOW = new Date('2026-11-04T12:00:00.000Z');

describe('planManualBilling, setting manual billing', () => {
  it('sets manual and clears the lapse markers, conditioned on the status it read', () => {
    expect(
      planManualBilling({
        mode: 'set',
        row: { subscriptionStatus: SubscriptionStatus.Trialing },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: true,
      value: {
        update: {
          UpdateExpression:
            'SET subscriptionStatus = :to, updatedAt = :now ' +
            'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt, billingMode',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from',
          ExpressionAttributeValues: {
            ':to': { S: SubscriptionStatus.Manual },
            ':from': { S: SubscriptionStatus.Trialing },
            ':now': { S: NOW.toISOString() },
          },
        },
        warnings: [],
        unlockTenants: false,
      },
    });
  });

  it('conditions on the row existing without a status, for a row that has none', () => {
    // A customer mapping left by an abandoned card form. Without the row
    // condition, a row deleted since the read would be recreated.
    const plan = planManualBilling({ mode: 'set', row: {}, now: NOW });

    expect(plan).toMatchObject({
      ok: true,
      value: {
        update: {
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND attribute_not_exists(subscriptionStatus)',
        },
      },
    });
    expect(plan.ok && plan.value.update.ExpressionAttributeValues).not.toHaveProperty(':from');
  });

  it.each(['set', 'revert'] as const)(
    'refuses, on %s, a row that account teardown has scrubbed',
    (mode) => {
      const plan = planManualBilling({
        mode,
        row: {
          subscriptionStatus:
            mode === 'set' ? SubscriptionStatus.Active : SubscriptionStatus.Manual,
        },
        now: NOW,
      });

      expect(plan).toMatchObject({
        ok: true,
        value: {
          update: {
            ConditionExpression: expect.stringContaining('attribute_not_exists(deletedAt)'),
          },
        },
      });
    },
  );

  it('refuses an org with no billing row', () => {
    expect(planManualBilling({ mode: 'set', row: undefined, now: NOW })).toStrictEqual({
      ok: false,
      refusal: 'The org has no billing row.',
    });
  });

  it('refuses an org that is already billed manually', () => {
    expect(
      planManualBilling({
        mode: 'set',
        row: { subscriptionStatus: SubscriptionStatus.Manual },
        now: NOW,
      }),
    ).toStrictEqual({ ok: false, refusal: 'The org is already billed manually.' });
  });

  it.each([SubscriptionStatus.GracePeriod, SubscriptionStatus.Canceled])(
    'warns that the tenants may still be locked when the row was %s',
    (subscriptionStatus) => {
      expect(
        planManualBilling({ mode: 'set', row: { subscriptionStatus }, now: NOW }),
      ).toMatchObject({
        ok: true,
        value: {
          warnings: [
            `The org was ${subscriptionStatus}, so its tenants may be write-locked or disabled. ` +
              'This script does not unlock them.',
          ],
        },
      });
    },
  );
});

describe('planManualBilling, reverting manual billing', () => {
  it('starts the paid grace period a lapsed subscription gets, dated from now', () => {
    expect(
      planManualBilling({
        mode: 'revert',
        row: { subscriptionStatus: SubscriptionStatus.Manual },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: true,
      value: {
        update: {
          UpdateExpression:
            'SET subscriptionStatus = :to, canceledAt = :now, gracePeriodEndsAt = :grace, updatedAt = :now REMOVE billingMode',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND attribute_not_exists(billingMode)',
          ExpressionAttributeValues: {
            ':to': { S: SubscriptionStatus.GracePeriod },
            ':from': { S: SubscriptionStatus.Manual },
            ':now': { S: NOW.toISOString() },
            ':grace': { S: '2026-12-04T12:00:00.000Z' },
          },
        },
        warnings: [],
        unlockTenants: false,
      },
    });
  });

  it('refuses an org that is not billed manually', () => {
    expect(
      planManualBilling({
        mode: 'revert',
        row: { subscriptionStatus: SubscriptionStatus.Active },
        now: NOW,
      }),
    ).toStrictEqual({ ok: false, refusal: 'The org is not billed manually (it is active).' });
  });

  it('conditions the revert on the billing mode still matching the value that was read', () => {
    const plan = planManualBilling({
      mode: 'revert',
      row: { subscriptionStatus: SubscriptionStatus.Manual, billingMode: 'legacy' },
      now: NOW,
    });

    expect(plan).toMatchObject({
      ok: true,
      value: {
        update: {
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from AND (attribute_not_exists(billingMode) OR billingMode = :seenBillingMode)',
          ExpressionAttributeValues: { ':seenBillingMode': { S: 'legacy' } },
        },
      },
    });
  });

  it('refuses to put a contract row into the grace period', () => {
    expect(
      planManualBilling({
        mode: 'revert',
        row: {
          subscriptionStatus: SubscriptionStatus.Manual,
          billingMode: BillingMode.Contract,
        },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: false,
      refusal:
        'Cannot revert a contract into the grace period. The row stays billed manually until a person changes it.',
    });
  });
});

describe('manualBillingExecuteFailure', () => {
  const input = { stage: 'any-stage', orgId: 'any-org', mode: 'set' as const };

  it('says nothing was written when the billing condition fails before the write', () => {
    expect(
      manualBillingExecuteFailure(
        new ConditionalCheckFailedException({ message: 'changed', $metadata: {} }),
        {
          ...input,
          rowWritten: false,
        },
      ),
    ).toStrictEqual([
      'Refused: the row changed since it was read, or account teardown has scrubbed it. Nothing was written.',
    ]);
  });

  it('says the row was written when a conditional check fails during unlock', () => {
    expect(
      manualBillingExecuteFailure(
        new ConditionalCheckFailedException({ message: 'tenant changed', $metadata: {} }),
        {
          ...input,
          rowWritten: true,
        },
      ),
    ).toStrictEqual([
      'tenant changed',
      'The billing row was updated. Tenants may still be locked. Re-run ./bin/unlock-tenants.ts --stage any-stage --org-id any-org --execute.',
    ]);
  });

  it('says the row was written when unlock fails with an AWS error', () => {
    expect(
      manualBillingExecuteFailure(new Error('AccessDeniedException'), {
        ...input,
        mode: 'set',
        rowWritten: true,
      }),
    ).toStrictEqual([
      'AccessDeniedException',
      'The billing row was updated. Tenants may still be locked. Re-run ./bin/unlock-tenants.ts --stage any-stage --org-id any-org --execute.',
    ]);
  });

  it('rethrows an error that happens before the billing row is written', () => {
    expect(
      manualBillingExecuteFailure(new Error('throttled'), { ...input, rowWritten: false }),
    ).toBeUndefined();
  });
});

const unlockingPlan: ManualBillingPlan = {
  update: {
    UpdateExpression: 'SET subscriptionStatus = :to',
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: {},
  },
  warnings: [],
  unlockTenants: true,
};

describe('runManualBillingUpdate', () => {
  it('writes the row and then unlocks tenants when the plan unlocks them', async () => {
    const order: string[] = [];

    await runManualBillingUpdate({
      execute: true,
      plan: unlockingPlan,
      write: async () => {
        order.push('write');
      },
      unlockTenants: async () => {
        order.push('unlock');
      },
    });

    expect(order).toStrictEqual(['write', 'unlock']);
  });

  it('does not write or unlock on a dry run', async () => {
    const write = vi.fn(async () => undefined);
    const unlockTenants = vi.fn(async () => undefined);

    await runManualBillingUpdate({ execute: false, plan: unlockingPlan, write, unlockTenants });

    expect(write).not.toHaveBeenCalled();
    expect(unlockTenants).not.toHaveBeenCalled();
  });
});

const CONTRACT_ORG = 'any-org';
const CONTRACT_CUSTOMER = 'cus_any';
const CONTRACT_SUBSCRIPTION = 'sub_contract';
const CONTRACT_METER = 'any-meter';
const CONTRACT_STAGE = 'any-stage';
const contractDdb = mockClient(DynamoDBClient);

const CONFIRMED_TRIAL = fingerprintContractConversion({
  stage: CONTRACT_STAGE,
  orgId: CONTRACT_ORG,
  subscriptionId: CONTRACT_SUBSCRIPTION,
  storedStripeCustomerId: CONTRACT_CUSTOMER,
  subscriptionStatus: SubscriptionStatus.Manual,
  seenSubscriptionId: 'sub_trial',
  stripeStatus: 'active',
});

function asContractFailure(
  result: ContractConversionResult,
): Exclude<ContractConversionResult, { ok: true }> {
  if (result.ok) throw new Error('expected the contract run to fail');
  return result;
}

function confirmedContract(seenSubscriptionId: string): string {
  return fingerprintContractConversion({
    stage: CONTRACT_STAGE,
    orgId: CONTRACT_ORG,
    subscriptionId: CONTRACT_SUBSCRIPTION,
    storedStripeCustomerId: CONTRACT_CUSTOMER,
    subscriptionStatus: SubscriptionStatus.Manual,
    seenSubscriptionId,
    billingMode: BillingMode.Contract,
    stripeStatus: 'active',
  });
}

function contractRow(subscriptionId: string, billingMode?: string) {
  return {
    Item: marshall(
      {
        pk: `ORG#${CONTRACT_ORG}`,
        sk: 'SUBSCRIPTION',
        orgId: CONTRACT_ORG,
        stripeCustomerId: CONTRACT_CUSTOMER,
        subscriptionStatus: SubscriptionStatus.Manual,
        subscriptionId,
        ...(billingMode ? { billingMode } : {}),
      },
      { removeUndefinedValues: true },
    ),
  };
}

function liveProfile(deleting = false) {
  return {
    Item: marshall({
      pk: `ORG#${CONTRACT_ORG}`,
      sk: 'PROFILE',
      ...(deleting ? { deleting: true } : {}),
    }),
  };
}

function contractSubscription(status = 'active'): Stripe.Subscription {
  return {
    id: CONTRACT_SUBSCRIPTION,
    status,
    customer: CONTRACT_CUSTOMER,
    items: {
      data: [
        {
          price: {
            id: 'price_any',
            recurring: { usage_type: 'metered', meter: 'mtr_any' },
          },
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

function contractDeps(): {
  deps: ContractSubscriptionDeps;
  retrieveSubscription: ReturnType<typeof vi.fn>;
  listInvoices: ReturnType<typeof vi.fn>;
} {
  const retrieveSubscription = vi.fn(async () => contractSubscription());
  const listInvoices = vi.fn(async () => ({ data: [], has_more: false }));
  const deps: ContractSubscriptionDeps = {
    dynamo: new DynamoDBClient({}),
    billingTableName: 'BillingTable',
    userInfoTableName: 'UserInfoTable',
    stripe: {
      subscriptions: { retrieve: retrieveSubscription },
      customers: { retrieve: vi.fn(async () => ({ id: CONTRACT_CUSTOMER }) as Stripe.Customer) },
      billing: {
        meters: {
          retrieve: vi.fn(async () => ({ event_name: CONTRACT_METER, status: 'active' })),
        },
      },
      subscriptionItems: {
        list: vi.fn(async () => ({
          data: [
            {
              id: 'si_meter',
              price: {
                id: 'price_any',
                recurring: { usage_type: 'metered' as const, meter: 'mtr_any' },
              },
            } as Stripe.SubscriptionItem,
          ],
          has_more: false,
        })),
      },
      invoices: { list: listInvoices },
    },
    isResourceMissing: (error) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === 'resource_missing',
  };
  return { deps, retrieveSubscription, listInvoices };
}

describe('runContractConversion', () => {
  let deleting = false;
  let billingSubscriptionIds = ['sub_trial'];
  let storedBillingMode: string | undefined;

  beforeEach(() => {
    contractDdb.reset();
    deleting = false;
    billingSubscriptionIds = ['sub_trial'];
    storedBillingMode = undefined;
    let billingReads = 0;
    contractDdb.on(GetItemCommand).callsFake((input) => {
      if (input.Key?.sk?.S === 'PROFILE') return liveProfile(deleting);
      const subscriptionId = billingSubscriptionIds[billingReads] ?? billingSubscriptionIds.at(-1);
      billingReads += 1;
      return contractRow(subscriptionId ?? 'sub_trial', storedBillingMode);
    });
    contractDdb.on(UpdateItemCommand).resolves({});
    contractDdb.on(TransactWriteItemsCommand).resolves({});
  });

  const base = {
    orgId: CONTRACT_ORG,
    subscriptionId: CONTRACT_SUBSCRIPTION,
    meterEventName: CONTRACT_METER,
    now: NOW,
    stage: CONTRACT_STAGE,
    confirmedFingerprint: CONFIRMED_TRIAL,
  };

  it('does not write or unlock on a dry run, and checks the subscription once', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: false,
      deps,
      unlockTenants,
    });

    expect(result).toMatchObject({
      ok: true,
      executed: false,
      openInvoices: [],
      fingerprint: CONFIRMED_TRIAL,
      seenSubscriptionId: 'sub_trial',
      subscriptionStatus: SubscriptionStatus.Manual,
      update: {
        UpdateExpression: expect.stringContaining(
          'billingMode = :billingMode, subscriptionId = :subscriptionId',
        ),
        ConditionExpression: expect.stringContaining('attribute_not_exists(billingMode)'),
      },
    });
    if (!result.ok) throw new Error('expected the dry run to succeed');
    expect(describeContractChange(result)).toStrictEqual([
      '  subscription: sub_trial -> sub_contract',
      '  status: manual -> manual',
      '  billing mode: (none) -> contract',
      '  stripe status: active',
      '  customer: cus_any',
    ]);
    expect(retrieveSubscription).toHaveBeenCalledTimes(1);
    expect(
      contractDdb.commandCalls(GetItemCommand).map((call) => call.args[0].input.Key),
    ).toStrictEqual([
      { pk: { S: `ORG#${CONTRACT_ORG}` }, sk: { S: 'SUBSCRIPTION' } },
      { pk: { S: `ORG#${CONTRACT_ORG}` }, sk: { S: 'PROFILE' } },
    ]);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('refuses a deleting org on a dry run and does not write', async () => {
    deleting = true;
    const { deps, retrieveSubscription } = contractDeps();

    const result = await runContractConversion({
      ...base,
      execute: false,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The org is deleted or being deleted.',
      storedSubscription: '(unavailable)',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(retrieveSubscription).not.toHaveBeenCalled();
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('writes the subscription both checks agreed on, then unlocks, when executed', async () => {
    const order: string[] = [];
    contractDdb.on(TransactWriteItemsCommand).callsFake(() => {
      order.push('write');
      return {};
    });
    const { deps, retrieveSubscription } = contractDeps();
    const unlockTenants = vi.fn(async () => {
      order.push('unlock');
    });

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toMatchObject({ ok: true, executed: true, openInvoices: [] });
    expect(retrieveSubscription).toHaveBeenCalledTimes(2);
    expect(order).toStrictEqual(['write', 'unlock']);
    const items =
      contractDdb.commandCalls(TransactWriteItemsCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.ConditionCheck).toMatchObject({
      Key: { pk: { S: `ORG#${CONTRACT_ORG}` }, sk: { S: 'PROFILE' } },
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(deleting)',
    });
    expect(items?.[1]?.Update).toMatchObject({
      UpdateExpression: expect.stringContaining(
        'billingMode = :billingMode, subscriptionId = :subscriptionId',
      ),
      ConditionExpression: expect.stringContaining('attribute_not_exists(billingMode)'),
      ExpressionAttributeValues: {
        ':seenSubscriptionId': { S: 'sub_trial' },
        ':subscriptionId': { S: CONTRACT_SUBSCRIPTION },
        ':stripeCustomerId': { S: CONTRACT_CUSTOMER },
      },
    });
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('does not write when the billing row subscription changes between the two checks', async () => {
    billingSubscriptionIds = ['sub_trial', 'sub_other'];
    const { deps, retrieveSubscription } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The subscription or the billing row changed between the check and the write.',
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(retrieveSubscription).toHaveBeenCalledTimes(2);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('does not write when the Stripe status changes between the two checks', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    retrieveSubscription
      .mockResolvedValueOnce(contractSubscription('active'))
      .mockResolvedValueOnce(contractSubscription('past_due'));

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The subscription or the billing row changed between the check and the write.',
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('writes when only the open invoices change between the two checks', async () => {
    const { deps, listInvoices } = contractDeps();
    listInvoices
      .mockResolvedValueOnce({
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
      })
      .mockResolvedValueOnce({ data: [], has_more: false });

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toMatchObject({ ok: true, executed: true, openInvoices: [] });
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('does not write when the second check finds the subscription has ended', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    retrieveSubscription
      .mockResolvedValueOnce(contractSubscription('active'))
      .mockResolvedValueOnce(contractSubscription('canceled'));
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toMatchObject({
      ok: false,
      written: false,
      refusal: 'The subscription has ended.',
    });
    expect(retrieveSubscription).toHaveBeenCalledTimes(2);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('does not call Stripe when the subscription id is not a Stripe subscription id', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      subscriptionId: 'not-a-subscription',
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toMatchObject({
      ok: false,
      written: false,
      refusal: 'Pass the contract subscription id (sub_ followed by letters and digits).',
    });
    expect(retrieveSubscription).not.toHaveBeenCalled();
    expect(contractDdb.commandCalls(GetItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('does not call Stripe when the meter event name is missing', async () => {
    const { deps, retrieveSubscription } = contractDeps();

    const result = await runContractConversion({
      ...base,
      meterEventName: '  ',
      execute: true,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toMatchObject({
      ok: false,
      written: false,
      refusal: 'STRIPE_METER_EVENT_NAME is not set.',
    });
    expect(retrieveSubscription).not.toHaveBeenCalled();
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('returns the ownership refusal and does not write when the subscription belongs to someone else', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    retrieveSubscription.mockResolvedValue({
      ...contractSubscription(),
      customer: 'cus_other',
    });

    const result = await runContractConversion({
      ...base,
      execute: false,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The subscription belongs to a different Stripe customer.',
      storedSubscription: '(unavailable)',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('does not unlock when deletion starts after the checks', async () => {
    contractDdb.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    );
    const { deps } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The org is deleted or being deleted.',
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(unlockTenants).not.toHaveBeenCalled();
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('does not unlock when the conditional write loses a race', async () => {
    contractDdb.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: 'cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      }),
    );
    const { deps } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: 'The billing row changed during the write.',
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('reports the row written when unlocking tenants fails', async () => {
    const { deps } = contractDeps();

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants: async () => {
        throw new Error('tenant unlock failed');
      },
    });

    expect(result).toMatchObject({
      ok: false,
      written: true,
      failure: { message: 'tenant unlock failed' },
    });
    expect(
      formatContractRunFailure(asContractFailure(result), {
        stage: CONTRACT_STAGE,
        orgId: CONTRACT_ORG,
      }),
    ).toBe(
      'tenant unlock failed\n' +
        'The billing row was updated. Tenants may still be locked. ' +
        `Re-run ./bin/unlock-tenants.ts --stage ${CONTRACT_STAGE} --org-id ${CONTRACT_ORG} --execute.`,
    );
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
    expect(contractDdb.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('refuses execute without the dry-run fingerprint and does not write', async () => {
    const { deps } = contractDeps();

    const result = await runContractConversion({
      ...base,
      confirmedFingerprint: '  ',
      execute: true,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal: CONTRACT_FINGERPRINT_REQUIRED,
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(
      formatContractRunFailure(asContractFailure(result), {
        stage: CONTRACT_STAGE,
        orgId: CONTRACT_ORG,
      }),
    ).toBe(
      `Refused: ${CONTRACT_FINGERPRINT_REQUIRED} Nothing was written.\n` +
        '  stored subscription: sub_trial\n' +
        `  target subscription: ${CONTRACT_SUBSCRIPTION}`,
    );
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('writes on a second invocation when --confirmed is the dry-run fingerprint', async () => {
    const { deps } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);
    const dry = await runContractConversion({
      ...base,
      execute: false,
      deps,
      unlockTenants,
    });
    if (!dry.ok) throw new Error('expected the dry run to succeed');

    const again = await runContractConversion({
      ...base,
      execute: true,
      confirmedFingerprint: dry.fingerprint,
      deps,
      unlockTenants,
    });

    expect(again).toMatchObject({ ok: true, executed: true });
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
    expect(unlockTenants).toHaveBeenCalledTimes(1);
  });

  it('does not write when another conversion lands between the dry run and execute', async () => {
    const { deps } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);
    const dry = await runContractConversion({
      ...base,
      execute: false,
      deps,
      unlockTenants,
    });
    if (!dry.ok) throw new Error('expected the dry run to succeed');
    billingSubscriptionIds = ['sub_other'];
    storedBillingMode = BillingMode.Contract;

    const again = await runContractConversion({
      ...base,
      execute: true,
      confirmedFingerprint: dry.fingerprint,
      replaceSubscriptionId: 'sub_other',
      deps,
      unlockTenants,
    });

    expect(again).toStrictEqual({
      ok: false,
      written: false,
      refusal: CONTRACT_FINGERPRINT_MISMATCH,
      storedSubscription: 'sub_other',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(
      formatContractRunFailure(asContractFailure(again), {
        stage: CONTRACT_STAGE,
        orgId: CONTRACT_ORG,
      }),
    ).toBe(
      `Refused: ${CONTRACT_FINGERPRINT_MISMATCH} Nothing was written.\n` +
        '  stored subscription: sub_other\n' +
        `  target subscription: ${CONTRACT_SUBSCRIPTION}`,
    );
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('refuses a contract on a different subscription when --replace-subscription is omitted', async () => {
    billingSubscriptionIds = ['sub_other'];
    storedBillingMode = BillingMode.Contract;
    const { deps } = contractDeps();

    const refused = await runContractConversion({
      ...base,
      execute: true,
      confirmedFingerprint: confirmedContract('sub_other'),
      deps,
      unlockTenants: async () => undefined,
    });

    expect(refused).toStrictEqual({
      ok: false,
      written: false,
      refusal:
        'The row is already a contract on sub_other. Pass --replace-subscription sub_other, then run the dry run again.',
      storedSubscription: 'sub_other',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('replaces a contract subscription when --replace-subscription is the stored id', async () => {
    billingSubscriptionIds = ['sub_other'];
    storedBillingMode = BillingMode.Contract;
    const { deps } = contractDeps();

    const written = await runContractConversion({
      ...base,
      execute: true,
      confirmedFingerprint: confirmedContract('sub_other'),
      replaceSubscriptionId: 'sub_other',
      deps,
      unlockTenants: async () => undefined,
    });

    expect(written).toMatchObject({
      ok: true,
      executed: true,
      seenSubscriptionId: 'sub_other',
      billingMode: BillingMode.Contract,
    });
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
    if (!written.ok) throw new Error('expected the replacement to be written');
    expect(describeContractChange(written)).toStrictEqual([
      '  subscription: sub_other -> sub_contract',
      '  status: manual -> manual',
      '  billing mode: contract -> contract',
      '  stripe status: active',
      '  customer: cus_any',
    ]);
  });

  it('does not write when --replace-subscription is not the stored subscription', async () => {
    billingSubscriptionIds = ['sub_other'];
    storedBillingMode = BillingMode.Contract;
    const { deps } = contractDeps();

    const result = await runContractConversion({
      ...base,
      execute: false,
      replaceSubscriptionId: 'sub_typo',
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toStrictEqual({
      ok: false,
      written: false,
      refusal:
        "--replace-subscription is sub_typo, and the billing row's subscription is sub_other. Run the dry run again.",
      storedSubscription: 'sub_other',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('reports an unknown outcome when the transaction throws', async () => {
    contractDdb.on(TransactWriteItemsCommand).rejects(new Error('throttled'));
    const { deps } = contractDeps();
    const unlockTenants = vi.fn(async () => undefined);

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants,
    });

    expect(result).toMatchObject({
      ok: false,
      written: 'unknown',
      failure: { message: 'throttled' },
    });
    expect(
      formatContractRunFailure(asContractFailure(result), {
        stage: CONTRACT_STAGE,
        orgId: CONTRACT_ORG,
      }),
    ).toBe(
      'throttled The write outcome is unknown. Check the billing row before running this again.',
    );
    expect(unlockTenants).not.toHaveBeenCalled();
  });

  it('throws before the write when Stripe fails, so the caller can say nothing was written', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    retrieveSubscription.mockRejectedValue(new Error('stripe down'));

    await expect(
      runContractConversion({
        ...base,
        execute: true,
        deps,
        unlockTenants: async () => undefined,
      }),
    ).rejects.toThrow('stripe down');
    expect(formatContractThrown(new Error('stripe down'))).toBe('stripe down Nothing was written.');
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('reports a throw from the re-check as not written', async () => {
    const { deps, retrieveSubscription } = contractDeps();
    retrieveSubscription
      .mockResolvedValueOnce(contractSubscription())
      .mockRejectedValueOnce(new Error('stripe down'));

    const result = await runContractConversion({
      ...base,
      execute: true,
      deps,
      unlockTenants: async () => undefined,
    });

    expect(result).toMatchObject({
      ok: false,
      written: false,
      storedSubscription: 'sub_trial',
      targetSubscription: CONTRACT_SUBSCRIPTION,
    });
    if (result.ok || result.written !== false) throw new Error('expected a refusal');
    expect(result.refusal).toBe('stripe down The check failed before the write.');
    expect(contractDdb.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  it('keeps a formatting error after a commit as a written row', () => {
    expect(formatContractExecuteError(new Error('bad output'), true)).toBe(
      'bad output The billing row was updated. The output failed after the write.',
    );
  });

  it('gives a stage lookup failure a message from before any write', () => {
    expect(formatStageLookupFailure(new Error('stage missing'))).toBe(
      'Could not read the stage before any write. stage missing Nothing was written.',
    );
  });

  it('does not tell the operator to re-run the unlock when the org is deleting', () => {
    const failure = new Error(`${DELETING_ORG_TENANT_MESSAGE} Tenants were not changed.`);
    expect(isDeletingOrgUnlockFailure(failure)).toBe(true);
    expect(
      manualBillingExecuteFailure(failure, {
        stage: CONTRACT_STAGE,
        orgId: CONTRACT_ORG,
        rowWritten: true,
        mode: 'set',
      }),
    ).toStrictEqual([
      `${DELETING_ORG_TENANT_MESSAGE} Tenants were not changed.`,
      'The billing row was updated. Tenants were not changed because the org is being deleted, or has no profile. ' +
        'unlock-tenants.ts uses that same deletion guard, so re-running it will not set tenants active.',
    ]);
  });
});

describe('findContractReplacementRefusal stored ids that cannot be named', () => {
  it('tells the operator to repair a contract row with no subscription id', () => {
    expect(
      findContractReplacementRefusal(
        { billingMode: BillingMode.Contract, subscriptionId: CONTRACT_SUBSCRIPTION },
        CONTRACT_SUBSCRIPTION,
      ),
    ).toBe(
      'The row is already a contract and has no subscription id. Repair the billing row by hand. ' +
        'No --replace-subscription value can name a missing id.',
    );
  });

  it('tells the operator to repair a padded stored subscription id and leaves it unchanged', () => {
    expect(
      findContractReplacementRefusal(
        {
          billingMode: BillingMode.Contract,
          seenSubscriptionId: ' sub_B ',
          subscriptionId: CONTRACT_SUBSCRIPTION,
        },
        'sub_B',
      ),
    ).toBe(
      'The row is already a contract and its stored subscription id is " sub_B ", ' +
        'which is not a subscription id --replace-subscription can pass. Repair the billing row by hand. ' +
        'The stored value is left unchanged.',
    );
    const padded = fingerprintContractConversion({
      stage: CONTRACT_STAGE,
      orgId: CONTRACT_ORG,
      subscriptionId: CONTRACT_SUBSCRIPTION,
      stripeStatus: 'active',
      storedStripeCustomerId: 'cus_any',
      seenSubscriptionId: ' sub_B ',
      billingMode: BillingMode.Contract,
    });
    const trimmed = fingerprintContractConversion({
      stage: CONTRACT_STAGE,
      orgId: CONTRACT_ORG,
      subscriptionId: CONTRACT_SUBSCRIPTION,
      stripeStatus: 'active',
      storedStripeCustomerId: 'cus_any',
      seenSubscriptionId: 'sub_B',
      billingMode: BillingMode.Contract,
    });
    expect(padded).not.toBe(trimmed);
  });
});

describe('unlock-tenants deletion guard', () => {
  it('stops before probing tenants when the org is deleting', () => {
    const source = readFileSync(new URL('../unlock-tenants.ts', import.meta.url), 'utf8');
    expect(source).toContain('isOrgDeletedOrDeleting');
    expect(source).toContain('DELETING_ORG_TENANT_MESSAGE');
  });
});

describe('resolveStageMeterEventName', () => {
  it('uses the stage usage worker meter when the shell has none', () => {
    expect(resolveStageMeterEventName('gb_month_meter', undefined)).toStrictEqual({
      ok: true,
      meterEventName: 'gb_month_meter',
    });
  });

  it('uses the stage meter when the shell names the same event', () => {
    expect(resolveStageMeterEventName('gb_month_meter', '  gb_month_meter  ')).toStrictEqual({
      ok: true,
      meterEventName: 'gb_month_meter',
    });
  });

  it('refuses a shell meter that is not the stage usage worker meter', () => {
    expect(resolveStageMeterEventName('gb_month_meter', 'other_meter')).toStrictEqual({
      ok: false,
      refusal:
        'STRIPE_METER_EVENT_NAME in the shell is "other_meter", and the stage usage worker has "gb_month_meter".',
    });
  });

  it('refuses when the stage usage worker has no meter event name', () => {
    expect(resolveStageMeterEventName('  ', 'gb_month_meter')).toStrictEqual({
      ok: false,
      refusal: 'The stage usage worker has no STRIPE_METER_EVENT_NAME.',
    });
  });
});

describe('formatInvoiceAmount', () => {
  it('prints US dollars in major units with the currency code', () => {
    expect(formatInvoiceAmount(2500, 'usd')).toBe('$25.00 USD');
  });

  it('prints a zero-decimal currency without a fractional part', () => {
    expect(formatInvoiceAmount(2500, 'jpy')).toBe('¥2500 JPY');
  });

  it('prints ISK and UGX with the two decimals Stripe uses in its API', () => {
    expect(formatInvoiceAmount(500, 'isk')).toBe('5.00 ISK');
    expect(formatInvoiceAmount(2500, 'ugx')).toBe('25.00 UGX');
  });

  it('prints a three-decimal currency', () => {
    expect(formatInvoiceAmount(1234, 'bhd')).toBe('1.234 BHD');
  });

  it('describes invoices in major units and leaves drafts marked', () => {
    expect(
      describeOpenInvoices([
        {
          id: 'in_open',
          amount: 2500,
          currency: 'usd',
          status: 'open',
          dueDate: '2025-12-01T00:00:00.000Z',
        },
        { id: 'in_draft', amount: 0, currency: 'usd', status: 'draft' },
      ]),
    ).toStrictEqual([
      '  invoices on this subscription (left as they are):',
      '    in_open: $25.00 USD, due 2025-12-01T00:00:00.000Z',
      '    in_draft: $0.00 USD, draft',
    ]);
  });

  it('says when the subscription has no invoices', () => {
    expect(describeOpenInvoices([])).toStrictEqual(['  invoices on this subscription: none']);
  });
});

describe('fingerprintContractConversion', () => {
  it('hashes a blank stored billing mode differently from an absent one', () => {
    const shared = {
      stage: CONTRACT_STAGE,
      orgId: CONTRACT_ORG,
      subscriptionId: CONTRACT_SUBSCRIPTION,
      storedStripeCustomerId: CONTRACT_CUSTOMER,
      stripeStatus: 'active',
      seenSubscriptionId: 'sub_trial',
      subscriptionStatus: SubscriptionStatus.Manual,
    };

    expect(fingerprintContractConversion({ ...shared, billingMode: '' })).not.toBe(
      fingerprintContractConversion(shared),
    );
  });

  it('does not ask to replace a contract that already names the target subscription', () => {
    expect(
      findContractReplacementRefusal(
        {
          billingMode: BillingMode.Contract,
          seenSubscriptionId: CONTRACT_SUBSCRIPTION,
          subscriptionId: CONTRACT_SUBSCRIPTION,
        },
        undefined,
      ),
    ).toBeUndefined();
  });
});
