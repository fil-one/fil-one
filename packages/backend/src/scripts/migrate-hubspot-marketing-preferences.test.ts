import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { HubSpotMarketingStatus } from '../lib/hubspot-client.ts';

const hubspotStatuses = new Map<string, HubSpotMarketingStatus | undefined>();
let listFailure: Error | undefined;
vi.mock('../lib/hubspot-client.ts', () => ({
  // Two contacts a page, so a test with three sees more than one page
  async *listContactEmails() {
    const emails = [...hubspotStatuses.keys()];
    for (let i = 0; i < emails.length; i += 2) yield emails.slice(i, i + 2);
    if (listFailure) throw listFailure;
  },
  getMarketingSubscriptionStatus: async (email: string) => hubspotStatuses.get(email),
}));

const mockGetPersonMarketingConsent = vi.fn();
vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/attio-client.ts')>()),
  isAttioEnabled: () => true,
  getPersonMarketingConsent: (email: string) => mockGetPersonMarketingConsent(email),
}));

const mockAddMarketingContact = vi.fn();
const mockUnsubscribeFromMarketing = vi.fn();
const mockIsMarketingListSet = vi.fn();
const mockIsSuppressedForMarketing = vi.fn();
vi.mock('../lib/sendgrid-marketing.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/sendgrid-marketing.ts')>()),
  isSuppressedForMarketing: (...args: unknown[]) => mockIsSuppressedForMarketing(...args),
  isMarketingListSet: () => mockIsMarketingListSet(),
  addMarketingContact: (...args: unknown[]) => mockAddMarketingContact(...args),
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
  getStageError,
  migrateMarketingPreferences,
} from './migrate-hubspot-marketing-preferences.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const NOW = new Date('2026-12-10T00:00:00.000Z');
const NO_ATTIO_CHOICE = { marketingOptInAt: undefined, marketingOptOutAt: undefined };

beforeEach(() => {
  vi.clearAllMocks();
  hubspotStatuses.clear();
  listFailure = undefined;
  mockGetPersonMarketingConsent.mockResolvedValue(NO_ATTIO_CHOICE);
  mockIsMarketingListSet.mockResolvedValue(true);
  mockIsSuppressedForMarketing.mockResolvedValue(false);
  mockAddMarketingContact.mockResolvedValue({ added: true });
  mockUnsubscribeFromMarketing.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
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

  it('takes an Attio opt-out newer than a HubSpot opt-in', () => {
    expect(
      getMarketingMove(
        { status: 'SUBSCRIBED', timestamp: '2026-03-01T00:00:00.000Z' },
        { marketingOptInAt: undefined, marketingOptOutAt: '2026-12-09T00:00:00.000Z' },
        NOW,
      ),
    ).toStrictEqual({ optedIn: false, at: new Date('2026-12-09T00:00:00.000Z') });
  });

  it('keeps an Attio opt-in over a HubSpot unsubscribe without a timestamp', () => {
    expect(
      getMarketingMove(
        { status: 'UNSUBSCRIBED', timestamp: undefined },
        { marketingOptInAt: '2026-03-01T00:00:00.000Z', marketingOptOutAt: undefined },
        NOW,
      ),
    ).toBeUndefined();
  });

  it('takes an Attio opt-out over a HubSpot opt-in without a timestamp', () => {
    expect(
      getMarketingMove(
        { status: 'SUBSCRIBED', timestamp: undefined },
        { marketingOptInAt: undefined, marketingOptOutAt: '2026-03-01T00:00:00.000Z' },
        NOW,
      ),
    ).toStrictEqual({ optedIn: false, at: new Date('2026-03-01T00:00:00.000Z') });
  });

  it('dates a HubSpot choice without a timestamp at the time of the move when Attio has none', () => {
    expect(
      getMarketingMove({ status: 'SUBSCRIBED', timestamp: undefined }, NO_ATTIO_CHOICE, NOW),
    ).toStrictEqual({ optedIn: true, at: NOW });
  });
});

describe('getStageError', () => {
  it.each([
    { when: 'FILONE_STAGE is not set', apply: false, stage: undefined, linkedStage: 'production' },
    {
      when: 'FILONE_STAGE is not the linked stage',
      apply: false,
      stage: 'production',
      linkedStage: 'staging',
    },
    { when: '--apply is used on staging', apply: true, stage: 'staging', linkedStage: 'staging' },
  ])('refuses to run when $when', ({ apply, stage, linkedStage }) => {
    expect(getStageError({ apply, stage, linkedStage })).toEqual(expect.any(String));
  });

  it.each([
    { run: '--apply on production', apply: true, stage: 'production' },
    { run: 'a dry run on staging', apply: false, stage: 'staging' },
  ])('allows $run', ({ apply, stage }) => {
    expect(getStageError({ apply, stage, linkedStage: stage })).toBeUndefined();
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
      listedAll: true,
      optedIn: 1,
      optedOut: 1,
      undated: 2,
      newerChoiceKept: 0,
      suppressionKept: 0,
      failed: [],
    });
    expect(mockAddMarketingContact).not.toHaveBeenCalled();
    expect(mockUnsubscribeFromMarketing).not.toHaveBeenCalled();
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('prints the counts so far after each page of contacts', async () => {
    await migrateMarketingPreferences({ apply: false, now: NOW });

    expect(vi.mocked(console.log).mock.calls).toStrictEqual([
      ['[migrate-marketing] 2 contacts: 1 opted in, 1 opted out, 0 failed'],
      ['[migrate-marketing] 3 contacts: 1 opted in, 1 opted out, 0 failed'],
    ]);
  });

  it('moves each choice into SendGrid and Attio when applied', async () => {
    await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(mockAddMarketingContact).toHaveBeenCalledWith({ email: 'in@example.com' });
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
    mockUnsubscribeFromMarketing.mockRejectedValue(new Error('any SendGrid failure'));

    const report = await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(report).toMatchObject({ optedIn: 1, failed: ['out@example.com'] });
    expect(mockAddMarketingContact).toHaveBeenCalledWith({ email: 'in@example.com' });
  });

  it('still reports what it moved when the contact list fails part way', async () => {
    listFailure = new Error('any HubSpot failure');

    const report = await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(report).toMatchObject({ listedAll: false, contacts: 3, optedIn: 1, optedOut: 1 });
  });

  it('reports a contact SendGrid refused to add and records no consent for it', async () => {
    mockAddMarketingContact.mockResolvedValue({ added: false, reason: 'rejected', status: 403 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW });

    expect(report).toMatchObject({ failed: ['in@example.com'] });
    expect(mockRecordMarketingConsent.mock.calls).toStrictEqual([
      [{ email: 'out@example.com', optedIn: false, at: NOW }],
    ]);
  });
});

describe('migrateMarketingPreferences for an address SendGrid suppresses', () => {
  it.each([{ apply: true }, { apply: false }])(
    'keeps the suppression over a HubSpot opt-in and counts it when apply=$apply',
    async ({ apply }) => {
      hubspotStatuses.set('any@example.com', { status: 'SUBSCRIBED', timestamp: undefined });
      mockIsSuppressedForMarketing.mockResolvedValue(true);

      const report = await migrateMarketingPreferences({ apply, now: NOW });

      expect(report).toMatchObject({ optedIn: 0, suppressionKept: 1, failed: [] });
      expect(mockIsSuppressedForMarketing).toHaveBeenCalledWith('any@example.com');
      expect(mockAddMarketingContact).not.toHaveBeenCalled();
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

  it('retries the suppression read after a 503', async () => {
    mockIsSuppressedForMarketing
      .mockRejectedValueOnce(new SendGridRequestError('any', 503, 'any'))
      .mockResolvedValueOnce(false);

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 1, failed: [] });
    expect(mockIsSuppressedForMarketing).toHaveBeenCalledTimes(2);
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
    mockAddMarketingContact
      .mockResolvedValueOnce({ added: false, reason: 'rejected', status: 429 })
      .mockResolvedValueOnce({ added: true });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 1, failed: [] });
    expect(mockAddMarketingContact).toHaveBeenCalledTimes(2);
  });

  it('reports the contact once the retries are spent', async () => {
    mockAddMarketingContact.mockResolvedValue({ added: false, reason: 'rejected', status: 429 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ optedIn: 0, failed: ['any@example.com'] });
    expect(mockAddMarketingContact).toHaveBeenCalledTimes(3);
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('does not retry a refusal that a retry cannot change', async () => {
    mockAddMarketingContact.mockResolvedValue({ added: false, reason: 'rejected', status: 403 });

    const report = await migrateMarketingPreferences({ apply: true, now: NOW, retry: RETRY });

    expect(report).toMatchObject({ failed: ['any@example.com'] });
    expect(mockAddMarketingContact).toHaveBeenCalledTimes(1);
  });
});

describe('migrateMarketingPreferences with no marketing list set', () => {
  beforeEach(() => {
    mockIsMarketingListSet.mockResolvedValue(false);
    hubspotStatuses.set('any@example.com', { status: 'SUBSCRIBED', timestamp: NOW.toISOString() });
  });

  it('refuses to apply and writes nothing', async () => {
    await expect(migrateMarketingPreferences({ apply: true, now: NOW })).rejects.toThrow(
      'Set SendGridMarketingListId on this stage before running with --apply.',
    );
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('still runs a dry run', async () => {
    await expect(migrateMarketingPreferences({ apply: false, now: NOW })).resolves.toMatchObject({
      optedIn: 1,
    });
  });
});
