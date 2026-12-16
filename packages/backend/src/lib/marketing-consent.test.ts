import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';

const mockAssertPerson = vi.fn();
const mockGetPersonMarketingConsent = vi.fn();
vi.mock('./attio-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./attio-client.ts')>()),
  assertPerson: (...args: unknown[]) => mockAssertPerson(...args),
  getPersonMarketingConsent: (...args: unknown[]) => mockGetPersonMarketingConsent(...args),
}));

import { recordMarketingConsent } from './marketing-consent.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const AT = new Date('2026-12-10T12:00:00.000Z');
const NOTHING_RECORDED = { marketingOptInAt: undefined, marketingOptOutAt: undefined };

beforeEach(() => {
  vi.clearAllMocks();
  mockAssertPerson.mockResolvedValue('any-record');
  mockGetPersonMarketingConsent.mockResolvedValue(NOTHING_RECORDED);
  process.env.FILONE_STAGE = Stage.Production;
});

afterEach(() => {
  process.env.FILONE_STAGE = ORIGINAL_STAGE;
});

describe('recordMarketingConsent', () => {
  it.each([
    { optedIn: true, attributes: { marketingOptInAt: '2026-12-10T12:00:00.000Z' } },
    { optedIn: false, attributes: { marketingOptOutAt: '2026-12-10T12:00:00.000Z' } },
  ])('records optedIn=$optedIn as its own timestamp', async ({ optedIn, attributes }) => {
    await recordMarketingConsent({ email: 'any@example.com', optedIn, at: AT });

    expect(mockAssertPerson).toHaveBeenCalledWith({ email: 'any@example.com', attributes });
  });

  it.each([
    {
      case: 'an opt-in',
      optedIn: true,
      recorded: { marketingOptInAt: '2026-12-10T12:03:00.000Z' },
    },
    {
      case: 'an opt-out',
      optedIn: false,
      recorded: { marketingOptOutAt: '2026-12-10T12:03:00.000Z' },
    },
  ])('keeps the newer time when $case older than the recorded one arrives', async (c) => {
    mockGetPersonMarketingConsent.mockResolvedValue({ ...NOTHING_RECORDED, ...c.recorded });

    await recordMarketingConsent({ email: 'any@example.com', optedIn: c.optedIn, at: AT });

    expect(mockAssertPerson).not.toHaveBeenCalled();
  });

  it('writes nothing when the same choice at the same time is already recorded', async () => {
    mockGetPersonMarketingConsent.mockResolvedValue({
      ...NOTHING_RECORDED,
      marketingOptOutAt: AT.toISOString(),
    });

    await recordMarketingConsent({ email: 'any@example.com', optedIn: false, at: AT });

    expect(mockAssertPerson).not.toHaveBeenCalled();
  });

  it('records an opt-in even when a newer opt-out is recorded', async () => {
    // Only the same attribute's time is compared; the opposite choice being
    // newer is history, and the opt-in time is still worth keeping.
    mockGetPersonMarketingConsent.mockResolvedValue({
      ...NOTHING_RECORDED,
      marketingOptOutAt: '2026-12-10T12:03:00.000Z',
    });

    await recordMarketingConsent({ email: 'any@example.com', optedIn: true, at: AT });

    expect(mockAssertPerson).toHaveBeenCalledWith({
      email: 'any@example.com',
      attributes: { marketingOptInAt: '2026-12-10T12:00:00.000Z' },
    });
  });

  it('writes nothing on a stage that keeps no Attio records', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await recordMarketingConsent({ email: 'any@example.com', optedIn: true, at: AT });

    expect(mockGetPersonMarketingConsent).not.toHaveBeenCalled();
    expect(mockAssertPerson).not.toHaveBeenCalled();
  });
});
