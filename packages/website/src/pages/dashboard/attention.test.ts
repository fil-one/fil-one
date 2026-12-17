import { describe, it, expect } from 'vitest';
import { PlanId, SubscriptionStatus } from '@filone/shared';
import type { AccessKey, BillingInfo } from '@filone/shared';

import { getAttentionItems, MAX_ATTENTION_ITEMS, type AttentionInput } from './attention.js';

const NOW = new Date('2026-12-07T12:00:00Z');
const TB = 1_000_000_000_000;

function billing(status: SubscriptionStatus, extra: Partial<BillingInfo['subscription']> = {}) {
  return {
    subscription: { planId: PlanId.PayAsYouGo, status, ...extra },
  } as BillingInfo;
}

function trialEndingIn(days: number) {
  return billing(SubscriptionStatus.Trialing, {
    trialEndsAt: new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
  });
}

function key(
  id: string,
  expiresAt: string | null,
  status: AccessKey['status'] = 'active',
): AccessKey {
  return {
    type: 'principal',
    principalId: 'any-principal',
    id,
    keyName: `key-${id}`,
    accessKeyId: `AKIA${id}`,
    createdAt: '2026-01-01T00:00:00Z',
    status,
    regions: [],
    expiresAt,
  } as AccessKey;
}

/** A healthy paid account that needs nothing; each test changes only what it is about. */
function input(overrides: Partial<AttentionInput> = {}): AttentionInput {
  return {
    billing: billing(SubscriptionStatus.Active),
    mayManageBilling: true,
    storageUsedBytes: 0,
    egressUsedBytes: 0,
    trialStorageLimitBytes: 1 * TB,
    trialEgressLimitBytes: 2 * TB,
    keys: [],
    now: NOW,
    ...overrides,
  };
}

function ids(overrides: Partial<AttentionInput>) {
  return getAttentionItems(input(overrides)).map((item) => item.id);
}

describe('getAttentionItems', () => {
  it('returns nothing for a healthy account', () => {
    expect(getAttentionItems(input())).toStrictEqual([]);
  });

  it('asks an owner to update payment when a payment failed', () => {
    expect(
      getAttentionItems(input({ billing: billing(SubscriptionStatus.PastDue) })),
    ).toMatchObject([{ id: 'payment-failed', severity: 'critical', action: { href: '/billing' } }]);
  });

  it('points a role that cannot manage billing at an owner instead of a billing link', () => {
    const [item] = getAttentionItems(
      input({ billing: billing(SubscriptionStatus.PastDue), mayManageBilling: false }),
    );
    expect(item).toMatchObject({
      id: 'payment-failed',
      detail: 'Ask an organization owner to update the payment method.',
    });
    expect(item.action).toBeUndefined();
  });

  it.each([
    [4, []],
    [3, ['trial-ending']],
    [0, ['trial-ending']],
  ])('flags a trial ending in %i days only once it is close', (days, expected) => {
    expect(ids({ billing: trialEndingIn(days) })).toStrictEqual(expected);
  });

  it.each([
    [2, 'warning'],
    [1, 'critical'],
  ])('rates a trial ending in %i days as %s', (days, severity) => {
    expect(getAttentionItems(input({ billing: trialEndingIn(days) }))).toMatchObject([
      { id: 'trial-ending', severity },
    ]);
  });

  it('flags a trial cap of zero as reached', () => {
    expect(
      getAttentionItems(input({ billing: trialEndingIn(20), trialEgressLimitBytes: 0 })),
    ).toMatchObject([{ id: 'trial-egress-cap', severity: 'critical' }]);
  });

  it.each([
    [0.79, null],
    [0.8, 'warning'],
    [0.95, 'critical'],
  ])('rates trial egress at %f of the cap as %s', (ratio, severity) => {
    const items = getAttentionItems(
      input({ billing: trialEndingIn(20), egressUsedBytes: ratio * 2 * TB }),
    );
    expect(items.find((item) => item.id === 'trial-egress-cap')?.severity ?? null).toBe(severity);
  });

  it('says reaching the egress cap disables the account, and how to avoid it', () => {
    const [item] = getAttentionItems(
      input({ billing: trialEndingIn(20), egressUsedBytes: 1.7 * TB }),
    );
    expect(item.detail).toBe(
      'Your account will be disabled at 2 TB. Add a payment method to keep going.',
    );
  });

  it('sends a role without billing rights to an owner when a cap nears', () => {
    const [item] = getAttentionItems(
      input({ billing: trialEndingIn(20), storageUsedBytes: 0.9 * TB, mayManageBilling: false }),
    );
    expect(item).toMatchObject({
      detail: 'Uploads stop at 1 TB. Ask an organization owner to add a payment method.',
      action: undefined,
    });
  });

  it('ignores trial caps on a paid plan', () => {
    expect(ids({ egressUsedBytes: 5 * TB, storageUsedBytes: 5 * TB })).toStrictEqual([]);
  });

  it('shows no billing items to a role that cannot read billing', () => {
    expect(ids({ billing: undefined, egressUsedBytes: 5 * TB })).toStrictEqual([]);
  });

  it('groups every key expiring this week into one row', () => {
    const items = getAttentionItems(
      input({
        keys: [
          key('a', '2026-12-09'),
          key('b', '2026-12-12'),
          key('c', '2027-03-01'),
          key('d', null),
        ],
      }),
    );
    expect(items).toMatchObject([
      { id: 'keys-expiring', severity: 'housekeeping', title: '2 API keys expire this week.' },
    ]);
  });

  it('names the key when only one expires this week', () => {
    expect(getAttentionItems(input({ keys: [key('a', '2026-12-09')] }))).toMatchObject([
      { id: 'keys-expiring', title: 'API key key-a expires this week.' },
    ]);
  });

  it.each([
    ['a key marked expired', key('a', '2026-12-09', 'expired')],
    ['a key that already expired', key('a', '2026-12-01')],
  ])('leaves out %s from the expiring keys', (_case, expired) => {
    expect(getAttentionItems(input({ keys: [expired] }))).toStrictEqual([]);
  });

  it('lists a critical item above a warning built before it', () => {
    // The trial-ending row is built first, as a warning; the egress row after it is critical
    expect(ids({ billing: trialEndingIn(3), egressUsedBytes: 1.97 * TB })).toStrictEqual([
      'trial-egress-cap',
      'trial-ending',
    ]);
  });

  it('keeps billing problems above housekeeping and caps the list', () => {
    const items = getAttentionItems(
      input({
        billing: trialEndingIn(1),
        egressUsedBytes: 1.95 * TB,
        storageUsedBytes: 0.9 * TB,
        keys: [key('a', '2026-12-09')],
      }),
    );
    expect(items).toHaveLength(MAX_ATTENTION_ITEMS);
    expect(items.map((item) => item.id)).toStrictEqual([
      'trial-ending',
      'trial-egress-cap',
      'trial-storage-cap',
    ]);
  });
});
