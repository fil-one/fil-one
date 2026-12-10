import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';

const mockAssertPerson = vi.fn();
vi.mock('./attio-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./attio-client.ts')>()),
  assertPerson: (...args: unknown[]) => mockAssertPerson(...args),
}));

import { recordMarketingConsent } from './marketing-consent.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const AT = new Date('2026-12-10T12:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  mockAssertPerson.mockResolvedValue('any-record');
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

  it('writes nothing on a stage that keeps no Attio records', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await recordMarketingConsent({ email: 'any@example.com', optedIn: true, at: AT });

    expect(mockAssertPerson).not.toHaveBeenCalled();
  });
});
