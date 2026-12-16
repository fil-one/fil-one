import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({
  Resource: { MarketingConsentQueue: { url: 'https://sqs.example.com/marketing-consent.fifo' } },
}));

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: class {
    send = sendMock;
  },
  SendMessageBatchCommand: class {
    input: unknown;

    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

import {
  enqueueMarketingConsentChanges,
  parseMarketingConsentMessage,
} from './marketing-consent-queue.ts';

const AT = new Date('2026-12-10T12:00:00.000Z');

interface SentBatch {
  QueueUrl: string;
  Entries: {
    Id: string;
    MessageBody: string;
    MessageGroupId: string;
    MessageDeduplicationId: string;
  }[];
}

/** The batch inputs the client was handed, in order. */
function getSentBatches(): SentBatch[] {
  return sendMock.mock.calls.map(([command]) => command.input as SentBatch);
}

/** `count` distinct changes, one per address. */
function buildChanges(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    email: `any-${i}@example.com`,
    optedIn: false,
    at: AT,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  sendMock.mockResolvedValue({ Successful: [], Failed: [] });
});

describe('enqueueMarketingConsentChanges', () => {
  it('sends a change that the worker reads back unchanged', async () => {
    const change = { email: 'any@example.com', optedIn: true, at: AT };

    await enqueueMarketingConsentChanges([change]);

    const [batch] = getSentBatches();
    expect(batch.QueueUrl).toBe('https://sqs.example.com/marketing-consent.fifo');
    expect(parseMarketingConsentMessage(batch.Entries[0].MessageBody)).toStrictEqual(change);
  });

  it('splits more than ten changes across SQS batch calls', async () => {
    await enqueueMarketingConsentChanges(buildChanges(23));

    expect(getSentBatches().map((batch) => batch.Entries.length)).toStrictEqual([10, 10, 3]);
  });

  it('sends nothing for an empty list of changes', async () => {
    await enqueueMarketingConsentChanges([]);

    expect(sendMock).not.toHaveBeenCalled();
  });

  it('groups changes to one address whatever its case', async () => {
    await enqueueMarketingConsentChanges([
      { email: 'Any@Example.com', optedIn: false, at: AT },
      { email: 'any@example.com', optedIn: true, at: AT },
    ]);

    const [first, second] = getSentBatches()[0].Entries;
    expect(first.MessageGroupId).toBe(second.MessageGroupId);
  });

  it('gives a redelivered change the same deduplication id', async () => {
    const change = { email: 'any@example.com', optedIn: false, at: AT };

    await enqueueMarketingConsentChanges([change]);
    await enqueueMarketingConsentChanges([change]);

    const [first, second] = getSentBatches();
    expect(first.Entries[0].MessageDeduplicationId).toBe(second.Entries[0].MessageDeduplicationId);
  });

  it.each([
    { case: 'the opposite choice', other: { optedIn: true, at: AT } },
    { case: 'another time', other: { optedIn: false, at: new Date('2026-12-10T12:01:00.000Z') } },
  ])('gives a change at $case its own deduplication id', async ({ other }) => {
    await enqueueMarketingConsentChanges([
      { email: 'any@example.com', optedIn: false, at: AT },
      { email: 'any@example.com', ...other },
    ]);

    const [first, second] = getSentBatches()[0].Entries;
    expect(first.MessageDeduplicationId).not.toBe(second.MessageDeduplicationId);
  });

  it('rejects when SQS refuses any change, so the webhook answers 500', async () => {
    sendMock.mockResolvedValue({
      Successful: [],
      Failed: [{ Id: '0', Code: 'InternalError', SenderFault: false }],
    });

    await expect(enqueueMarketingConsentChanges(buildChanges(1))).rejects.toThrow(
      'SQS refused 1 marketing consent changes: InternalError',
    );
  });
});
