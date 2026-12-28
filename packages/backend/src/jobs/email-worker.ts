// Sends the emails other jobs queued (lib/email-queue.ts), one per invocation.
//
// A failed send throws, so SQS delivers the message again and, once its
// attempts run out, parks it in the dead-letter queue. Delivery is at least
// once: after a timeout SendGrid may have accepted the message, and the retry
// then sends a second copy. That is better than the person missing it.

import type { SQSEvent } from 'aws-lambda';
import { parseQueuedMail, type QueuedMail } from '../lib/email-queue.ts';
import { sendMail } from '../lib/mailer.ts';

export async function handler(event: SQSEvent): Promise<void> {
  // One message per invocation (batch size 1), so an error escaping this
  // handler returns exactly the failed message to the queue.
  for (const record of event.Records) {
    await deliverMail(parseQueuedMail(record.body));
  }
}

async function deliverMail({ message, context, notAfter }: QueuedMail): Promise<void> {
  const logPrefix = `[${context.source}]`;

  if (notAfter && Date.now() >= notAfter.getTime()) {
    console.warn(`${logPrefix} Dropped an email that is out of date`, {
      notAfter: notAfter.toISOString(),
      ...context.logFields,
    });
    return;
  }

  const result = await sendMail(message, context);
  if (result.sent) {
    console.log(`${logPrefix} Sent`, context.logFields);
    return;
  }
  // Retrying would not help: this stage has no SendGrid key
  if (result.reason === 'stage_sends_no_mail') return;

  // sendMail has logged SendGrid's answer
  throw new Error(`${logPrefix} Email not sent: ${result.reason}`);
}
