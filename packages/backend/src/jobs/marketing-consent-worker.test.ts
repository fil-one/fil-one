import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQSEvent } from 'aws-lambda';

const mockRecordMarketingConsent = vi.fn();
vi.mock('../lib/marketing-consent.ts', () => ({
  recordMarketingConsent: (...args: unknown[]) => mockRecordMarketingConsent(...args),
}));

import { handler } from './marketing-consent-worker.ts';

function buildSqsEvent(body: unknown): SQSEvent {
  return { Records: [{ body: JSON.stringify(body) }] } as SQSEvent;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRecordMarketingConsent.mockResolvedValue(undefined);
});

describe('marketing-consent-worker handler', () => {
  it('records the queued change in Attio at the time of the event', async () => {
    await handler(
      buildSqsEvent({ email: 'any@example.com', optedIn: false, at: '2026-12-10T12:00:00.000Z' }),
    );

    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: 'any@example.com',
      optedIn: false,
      at: new Date('2026-12-10T12:00:00.000Z'),
    });
  });

  it('rejects when Attio fails, so SQS delivers the change again', async () => {
    mockRecordMarketingConsent.mockRejectedValue(new Error('any Attio failure'));

    await expect(
      handler(
        buildSqsEvent({ email: 'any@example.com', optedIn: true, at: '2026-12-10T12:00:00.000Z' }),
      ),
    ).rejects.toThrow('any Attio failure');
  });
});
