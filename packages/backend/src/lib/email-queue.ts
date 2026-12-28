// Delivery for the email worker (jobs/email-worker.ts).
//
// A job that sends email hands each message to this queue, one per recipient,
// instead of calling SendGrid itself. SQS then retries each recipient's copy
// separately and gives up into a dead-letter queue, so one failed send neither
// blocks the others nor disappears.
//
// Never queue a message that carries a credential, such as an invitation link
// or a deletion code: the body waits in SQS, for up to 14 days in the
// dead-letter queue. Those emails call `sendMail` directly.

import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Resource } from 'sst';
import type { MailContext, MailMessage } from './mailer.ts';

// Send to the client's regional endpoint. In AWS that is the queue URL's host
// anyway; a local emulator returns queue URLs on a host the Lambda can't reach.
const sqs = new SQSClient({ useQueueUrlAsEndpoint: false });

export interface QueuedMail {
  message: MailMessage;
  /** Who queued it and what names it in the log, as for `sendMail`. */
  context: MailContext;
  /**
   * When the message stops being true, such as "5 days left". A copy not sent
   * by then is dropped, including one moved back from the dead-letter queue.
   */
  notAfter?: Date | undefined;
}

/** A queued message as it travels through SQS: JSON has no Date. */
interface QueuedMailBody extends Omit<QueuedMail, 'notAfter'> {
  notAfter?: string | undefined;
}

/** Queue one message for one recipient. Throws when SQS does not take it. */
export async function enqueueMail({ message, context, notAfter }: QueuedMail): Promise<void> {
  const body: QueuedMailBody = { message, context, notAfter: notAfter?.toISOString() };
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: Resource.EmailQueue.url,
      MessageBody: JSON.stringify(body),
    }),
  );
}

/** Read a message back from the body `enqueueMail` sent. */
export function parseQueuedMail(body: string): QueuedMail {
  // Only enqueueMail writes to this queue, so the body is its message
  const { message, context, notAfter } = JSON.parse(body) as QueuedMailBody;
  return { message, context, notAfter: notAfter === undefined ? undefined : new Date(notAfter) };
}
