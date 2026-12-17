import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { HubSpotMarketingStatus } from '../lib/hubspot-client.ts';

const hubspotStatuses = new Map<string, HubSpotMarketingStatus | undefined>();
vi.mock('../lib/hubspot-client.ts', () => ({
  async *listContactEmails() {
    yield [...hubspotStatuses.keys()];
  },
  getMarketingSubscriptionStatus: async (email: string) => hubspotStatuses.get(email),
}));

const mockGetPersonMarketingConsent = vi.fn();
vi.mock('../lib/attio-client.ts', () => ({
  isAttioEnabled: () => true,
  getPersonMarketingConsent: (email: string) => mockGetPersonMarketingConsent(email),
}));

const mockSubscribeToMarketing = vi.fn();
const mockUnsubscribeFromMarketing = vi.fn();
const mockIsMarketingListSet = vi.fn();
vi.mock('../lib/sendgrid-marketing.ts', () => ({
  isMarketingListSet: () => mockIsMarketingListSet(),
  subscribeToMarketing: (...args: unknown[]) => mockSubscribeToMarketing(...args),
  unsubscribeFromMarketing: (...args: unknown[]) => mockUnsubscribeFromMarketing(...args),
}));

const mockRecordMarketingConsent = vi.fn();
vi.mock('../lib/marketing-consent.ts', () => ({
  recordMarketingConsent: (...args: unknown[]) => mockRecordMarketingConsent(...args),
}));

import {
  getMarketingMove,
  migrateMarketingPreferences,
} from './migrate-hubspot-marketing-preferences.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const NOW = new Date('2026-12-10T00:00:00.000Z');
const NO_ATTIO_CHOICE = { marketingOptInAt: undefined, marketingOptOutAt: undefined };

beforeEach(() => {
  vi.clearAllMocks();
  hubspotStatuses.clear();
  mockGetPersonMarketingConsent.mockResolvedValue(NO_ATTIO_CHOICE);
  mockIsMarketingListSet.mockResolvedValue(true);
  mockSubscribeToMarketing.mockResolvedValue({ added: true });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.FILONE_STAGE = Stage.Production;
});

afterEach(() => {
  process.env.FILONE_STAGE = ORIGINAL_STAGE;
});

describe('getMarketingMove', () => {
  it.each([
    { status: 'SUBSCRIBED' as const, optedIn: true },
    { status: 'UNSUBSCRIBED' as const, optedIn: false },
  ])("moves $status as optedIn=$optedIn at HubSpot's time", ({ status, optedIn }) => {
    expect(
      getMarketingMove({ status, timestamp: '2026-03-01T00:00:00.000Z' }, NO_ATTIO_CHOICE, NOW),
    ).toStrictEqual({ optedIn, at: new Date('2026-03-01T00:00:00.000Z') });
  });

  it('moves nothing for a contact who never chose', () => {
    expect(
      getMarketingMove({ status: 'NOT_SPECIFIED', timestamp: undefined }, NO_ATTIO_CHOICE, NOW),
    ).toBeUndefined();
  });

  it('keeps a newer Attio opt-in over an older HubSpot unsubscribe', () => {
    expect(
      getMarketingMove(
        { status: 'UNSUBSCRIBED', timestamp: '2026-03-01T00:00:00.000Z' },
        { marketingOptInAt: '2026-12-09T00:00:00.000Z', marketingOptOutAt: undefined },
        NOW,
      ),
    ).toBeUndefined();
  });

  it('applies a HubSpot choice newer than the Attio one', () => {
    expect(
      getMarketingMove(
        { status: 'UNSUBSCRIBED', timestamp: '2026-12-09T00:00:00.000Z' },
        { marketingOptInAt: '2026-03-01T00:00:00.000Z', marketingOptOutAt: undefined },
        NOW,
      ),
    ).toStrictEqual({ optedIn: false, at: new Date('2026-12-09T00:00:00.000Z') });
  });

  it('dates a HubSpot choice without a timestamp at the time of the move', () => {
    expect(
      getMarketingMove({ status: 'SUBSCRIBED', timestamp: undefined }, NO_ATTIO_CHOICE, NOW),
    ).toStrictEqual({ optedIn: true, at: NOW });
  });
});

describe('migrateMarketingPreferences', () => {
  beforeEach(() => {
    hubspotStatuses.set('in@example.com', { status: 'SUBSCRIBED', timestamp: undefined });
    hubspotStatuses.set('out@example.com', { status: 'UNSUBSCRIBED', timestamp: undefined });
    hubspotStatuses.set('never@example.com', undefined);
  });

  it('writes nothing on a dry run and reports what it would move', async () => {
    const report = await migrateMarketingPreferences({ apply: false, now: NOW });

    expect(report).toStrictEqual({
      contacts: 3,
      optedIn: 1,
      optedOut: 1,
      newerChoiceKept: 0,
      failed: [],
    });
    expect(mockSubscribeToMarketing).not.toHaveBeenCalled();
    expect(mockUnsubscribeFromMarketing).not.toHaveBeenCalled();
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('moves each choice into SendGrid and Attio when applied', async () => {
    await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(mockSubscribeToMarketing).toHaveBeenCalledWith({ email: 'in@example.com' });
    expect(mockUnsubscribeFromMarketing).toHaveBeenCalledWith(['out@example.com']);
    expect(mockRecordMarketingConsent.mock.calls).toStrictEqual([
      [{ email: 'in@example.com', optedIn: true, at: NOW }],
      [{ email: 'out@example.com', optedIn: false, at: NOW }],
    ]);
  });

  it('reports a contact whose write failed and carries on with the rest', async () => {
    mockSubscribeToMarketing.mockRejectedValue(new Error('any SendGrid failure'));

    const report = await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(report).toMatchObject({ optedOut: 1, failed: ['in@example.com'] });
    expect(mockUnsubscribeFromMarketing).toHaveBeenCalledWith(['out@example.com']);
  });

  it('reports a contact SendGrid refused to add and records no consent for it', async () => {
    mockSubscribeToMarketing.mockResolvedValue({ added: false, reason: 'rejected', status: 403 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(report).toMatchObject({ failed: ['in@example.com'] });
    expect(mockRecordMarketingConsent.mock.calls).toStrictEqual([
      [{ email: 'out@example.com', optedIn: false, at: NOW }],
    ]);
  });
});

describe('migrateMarketingPreferences with no marketing list set', () => {
  beforeEach(() => {
    mockIsMarketingListSet.mockResolvedValue(false);
    hubspotStatuses.set('any@example.com', { status: 'SUBSCRIBED', timestamp: NOW.toISOString() });
  });

  it('refuses to apply', async () => {
    await expect(migrateMarketingPreferences({ apply: true, now: NOW })).rejects.toThrow(
      'Set SendGridMarketingListId on this stage before running with --apply.',
    );
  });

  it('still runs a dry run', async () => {
    await expect(migrateMarketingPreferences({ apply: false, now: NOW })).resolves.toMatchObject({
      optedIn: 1,
    });
  });
});
