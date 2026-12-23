import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({
  Resource: { EmailQueue: { url: 'https://sqs.example.com/any-email-queue' } },
}));

const sqsMock = mockClient(SQSClient);

import { enqueueMail, parseQueuedMail, type QueuedMail } from './email-queue.ts';

const mail: QueuedMail = {
  message: {
    to: 'any@example.com',
    subject: 'Any subject',
    text: 'Any text',
    html: '<p>Any text</p>',
    fromName: 'Any sender',
  },
  context: { source: 'any-job', logFields: { orgId: 'any-org' } },
  notAfter: new Date('2026-12-26T10:00:00.000Z'),
};

function getSentInput() {
  return sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
}

beforeEach(() => {
  sqsMock.reset();
  sqsMock.on(SendMessageCommand).resolves({});
});

describe('enqueueMail', () => {
  it('sends the message to the email queue', async () => {
    await enqueueMail(mail);

    expect(getSentInput()).toMatchObject({ QueueUrl: 'https://sqs.example.com/any-email-queue' });
  });

  it.each([
    ['with an expiry', mail],
    ['without one', { ...mail, notAfter: undefined }],
  ])('queues a message %s that reads back unchanged', async (_case, queued) => {
    await enqueueMail(queued);

    expect(parseQueuedMail(getSentInput()?.MessageBody ?? '')).toStrictEqual(queued);
  });

  it('throws when SQS refuses the message', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('any SQS failure'));

    await expect(enqueueMail(mail)).rejects.toThrow('any SQS failure');
  });
});
