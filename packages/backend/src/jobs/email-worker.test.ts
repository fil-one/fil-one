import type { SQSEvent } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { sendMail } from '../lib/mailer.ts';

vi.mock('sst', () => ({
  Resource: { EmailQueue: { url: 'https://sqs.example.com/any-email-queue' } },
}));

const mockSendMail = vi.fn<typeof sendMail>();
vi.mock('../lib/mailer.ts', () => ({
  sendMail: (...args: Parameters<typeof sendMail>) => mockSendMail(...args),
}));

import { handler } from './email-worker.ts';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const message = {
  to: 'any@example.com',
  subject: 'Any subject',
  text: 'Any text',
  html: '<p>Any text</p>',
};
const context = { source: 'any-job', logFields: { orgId: 'any-org' } };

/** An SQS delivery of one queued email. */
function buildDelivery(queued: { notAfter?: string } = {}): SQSEvent {
  // The handler reads only the body
  return { Records: [{ body: JSON.stringify({ message, context, ...queued }) }] } as SQSEvent;
}

beforeEach(() => {
  mockSendMail.mockReset().mockResolvedValue({ sent: true });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('email-worker', () => {
  it('sends the queued message under the context of the job that queued it', async () => {
    await handler(buildDelivery());

    expect(mockSendMail.mock.calls).toStrictEqual([[message, context]]);
  });

  it.each([
    { reason: 'rejected' as const, status: 500, body: '' },
    { reason: 'request_failed' as const },
  ])('fails the delivery when the send comes back $reason, so SQS retries it', async (failure) => {
    mockSendMail.mockResolvedValue({ sent: false, ...failure });

    await expect(handler(buildDelivery())).rejects.toThrow(failure.reason);
  });

  it('finishes the delivery on a stage that sends no mail', async () => {
    mockSendMail.mockResolvedValue({ sent: false, reason: 'stage_sends_no_mail' });

    await expect(handler(buildDelivery())).resolves.toBeUndefined();
  });

  it.each([
    { when: 'a second before', notAfter: '2026-12-26T10:00:01.000Z', sends: 1 },
    { when: 'at', notAfter: NOW.toISOString(), sends: 0 },
  ])('sends $sends copies $when its expiry', async ({ notAfter, sends }) => {
    await handler(buildDelivery({ notAfter }));

    expect(mockSendMail).toHaveBeenCalledTimes(sends);
  });
});
