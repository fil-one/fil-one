import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { BillingMode, SubscriptionStatus } from '@filone/shared';

import {
  manualBillingExecuteFailure,
  planManualBilling,
  runManualBillingUpdate,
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

describe('planManualBilling, marking a contract', () => {
  it('writes the contract subscription id on a manual row and clears grace markers', () => {
    expect(
      planManualBilling({
        mode: 'set',
        contract: true,
        subscriptionId: 'sub_contract',
        row: { subscriptionStatus: SubscriptionStatus.Manual },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: true,
      value: {
        update: {
          UpdateExpression:
            'SET billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now ' +
            'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from',
          ExpressionAttributeValues: {
            ':billingMode': { S: 'contract' },
            ':subscriptionId': { S: 'sub_contract' },
            ':from': { S: SubscriptionStatus.Manual },
            ':now': { S: NOW.toISOString() },
          },
        },
        warnings: [],
        unlockTenants: true,
      },
    });
  });

  it('sets manual, the contract mark, and the subscription id, and unlocks tenants', () => {
    expect(
      planManualBilling({
        mode: 'set',
        contract: true,
        subscriptionId: 'sub_contract',
        row: { subscriptionStatus: SubscriptionStatus.GracePeriod },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: true,
      value: {
        update: {
          UpdateExpression:
            'SET subscriptionStatus = :to, billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now ' +
            'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND subscriptionStatus = :from',
          ExpressionAttributeValues: {
            ':to': { S: SubscriptionStatus.Manual },
            ':billingMode': { S: 'contract' },
            ':subscriptionId': { S: 'sub_contract' },
            ':from': { S: SubscriptionStatus.GracePeriod },
            ':now': { S: NOW.toISOString() },
          },
        },
        warnings: [],
        unlockTenants: true,
      },
    });
  });

  it('refuses a contract conversion that has no subscription id', () => {
    expect(
      planManualBilling({
        mode: 'set',
        contract: true,
        row: { subscriptionStatus: SubscriptionStatus.Trialing },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: false,
      refusal: 'A contract conversion needs the contract subscription id (sub_...).',
    });
  });

  it('refuses a subscription id when the row is not being marked as a contract', () => {
    expect(
      planManualBilling({
        mode: 'set',
        subscriptionId: 'sub_contract',
        row: { subscriptionStatus: SubscriptionStatus.Trialing },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: false,
      refusal: '--subscription-id is only used with --contract.',
    });
  });

  it('refuses the contract mark together with a revert', () => {
    expect(
      planManualBilling({
        mode: 'revert',
        contract: true,
        row: { subscriptionStatus: SubscriptionStatus.Manual },
        now: NOW,
      }),
    ).toStrictEqual({
      ok: false,
      refusal: 'Cannot mark a contract while reverting manual billing.',
    });
  });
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

describe('runManualBillingUpdate', () => {
  it('writes the row and then unlocks tenants when the plan is a contract conversion', async () => {
    const order: string[] = [];
    const plan = planManualBilling({
      mode: 'set',
      contract: true,
      subscriptionId: 'sub_contract',
      row: { subscriptionStatus: SubscriptionStatus.GracePeriod },
      now: NOW,
    });
    if (!plan.ok) throw new Error(plan.refusal);

    await runManualBillingUpdate({
      execute: true,
      plan: plan.value,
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
    const plan = planManualBilling({
      mode: 'set',
      contract: true,
      subscriptionId: 'sub_contract',
      row: { subscriptionStatus: SubscriptionStatus.Trialing },
      now: NOW,
    });
    if (!plan.ok) throw new Error(plan.refusal);

    await runManualBillingUpdate({ execute: false, plan: plan.value, write, unlockTenants });

    expect(write).not.toHaveBeenCalled();
    expect(unlockTenants).not.toHaveBeenCalled();
  });
});
