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
vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/attio-client.ts')>()),
  isAttioEnabled: () => true,
  getPersonMarketingConsent: (email: string) => mockGetPersonMarketingConsent(email),
}));

const mockSubscribeToMarketing = vi.fn();
const mockUnsubscribeFromMarketing = vi.fn();
const mockIsMarketingListSet = vi.fn();
const mockGetSuppressedInMarketingGroup = vi.fn();
vi.mock('../lib/sendgrid-marketing.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/sendgrid-marketing.ts')>()),
  getSuppressedInMarketingGroup: (...args: unknown[]) => mockGetSuppressedInMarketingGroup(...args),
  isMarketingListSet: () => mockIsMarketingListSet(),
  subscribeToMarketing: (...args: unknown[]) => mockSubscribeToMarketing(...args),
  unsubscribeFromMarketing: (...args: unknown[]) => mockUnsubscribeFromMarketing(...args),
}));

const mockRecordMarketingConsent = vi.fn();
vi.mock('../lib/marketing-consent.ts', () => ({
  recordMarketingConsent: (...args: unknown[]) => mockRecordMarketingConsent(...args),
}));

import { AttioRequestError } from '../lib/attio-client.ts';
import { SendGridRequestError } from '../lib/sendgrid-marketing.ts';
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
  mockGetSuppressedInMarketingGroup.mockResolvedValue([]);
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
      suppressionKept: 0,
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
    // Contacts are moved concurrently, so the order of these two is not fixed
    expect(mockRecordMarketingConsent).toHaveBeenCalledTimes(2);
    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: 'in@example.com',
      optedIn: true,
      at: NOW,
    });
    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: 'out@example.com',
      optedIn: false,
      at: NOW,
    });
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

describe('migrateMarketingPreferences for an address suppressed in the marketing group', () => {
  it.each([{ apply: true }, { apply: false }])(
    'keeps the suppression over a HubSpot opt-in and counts it when apply=$apply',
    async ({ apply }) => {
      hubspotStatuses.set('any@example.com', { status: 'SUBSCRIBED', timestamp: undefined });
      mockGetSuppressedInMarketingGroup.mockResolvedValue(['any@example.com']);

      const report = await migrateMarketingPreferences({ apply, now: NOW });

      expect(report).toMatchObject({ optedIn: 0, suppressionKept: 1, failed: [] });
      expect(mockGetSuppressedInMarketingGroup).toHaveBeenCalledWith(['any@example.com']);
      expect(mockSubscribeToMarketing).not.toHaveBeenCalled();
      expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
    },
  );
});

describe('migrateMarketingPreferences when a call fails', () => {
  const RETRY = { retries: 2, minTimeout: 0 };

  beforeEach(() => {
    hubspotStatuses.set('any@example.com', { status: 'SUBSCRIBED', timestamp: undefined });
  });

  it.each([
    { call: 'the Attio read', mock: mockGetPersonMarketingConsent, answer: NO_ATTIO_CHOICE },
    { call: 'the Attio write', mock: mockRecordMarketingConsent, answer: undefined },
  ])('retries $call after a 429', async ({ mock, answer }) => {
    mock
      .mockRejectedValueOnce(new AttioRequestError('any', 429, 'any'))
      .mockResolvedValueOnce(answer);

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 1, failed: [] });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { call: 'the suppression search', mock: mockGetSuppressedInMarketingGroup, answer: [] },
    {
      call: 'clearing the suppression',
      mock: mockSubscribeToMarketing,
      answer: { added: true },
    },
  ])('retries $call after a 503', async ({ mock, answer }) => {
    mock
      .mockRejectedValueOnce(new SendGridRequestError('any', 503, 'any'))
      .mockResolvedValueOnce(answer);

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 1, failed: [] });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('retries an opt-out after a 429', async () => {
    hubspotStatuses.set('any@example.com', { status: 'UNSUBSCRIBED', timestamp: undefined });
    mockUnsubscribeFromMarketing
      .mockRejectedValueOnce(new SendGridRequestError('any', 429, 'any'))
      .mockResolvedValueOnce(undefined);

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedOut: 1, failed: [] });
    expect(mockUnsubscribeFromMarketing).toHaveBeenCalledTimes(2);
  });

  it('retries a list add that comes back rejected with a 429', async () => {
    mockSubscribeToMarketing
      .mockResolvedValueOnce({ added: false, reason: 'rejected', status: 429 })
      .mockResolvedValueOnce({ added: true });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 1, failed: [] });
    expect(mockSubscribeToMarketing).toHaveBeenCalledTimes(2);
  });

  it('reports the contact once the retries are spent', async () => {
    mockSubscribeToMarketing.mockResolvedValue({ added: false, reason: 'rejected', status: 429 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 0, failed: ['any@example.com'] });
    expect(mockSubscribeToMarketing).toHaveBeenCalledTimes(3);
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('does not retry a refusal that a retry cannot change', async () => {
    mockSubscribeToMarketing.mockResolvedValue({ added: false, reason: 'rejected', status: 403 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ failed: ['any@example.com'] });
    expect(mockSubscribeToMarketing).toHaveBeenCalledTimes(1);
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
