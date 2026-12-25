// Delivery for the marketing consent worker.
//
// The SendGrid webhook verifies the batch's signature and hands each marketing
// consent change to this queue, so it can acknowledge SendGrid before any Attio
// call runs. A batch of any size then reaches Attio: SQS keeps every change
// until the worker records it, redelivers a failed one, and gives up into a
// dead-letter queue after a bounded number of attempts.
//
// FIFO, grouped by address: SQS keeps at most one message per group in flight,
// so two changes for one person never run at once and race on Attio's read and
// write (lib/marketing-consent.ts). Deduplicating on the change itself drops
// SendGrid's redeliveries of a batch that arrive within the 5-minute window.

import { createHash } from 'node:crypto';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Resource } from 'sst';

// Send to the client's regional endpoint. In AWS that is the queue URL's host
// anyway; a local emulator returns queue URLs on a host the Lambda can't reach.
const sqs = new SQSClient({ useQueueUrlAsEndpoint: false });

/** The most messages one SendMessageBatch call takes. */
const SQS_BATCH_LIMIT = 10;

export interface MarketingConsentChange {
  email: string;
  optedIn: boolean;
  at: Date;
}

/** A change as it travels through the queue: JSON has no Date. */
interface MarketingConsentMessage {
  email: string;
  optedIn: boolean;
  at: string;
}

/**
 * Queue every change for the worker. Throws when SQS refuses any of them, so
 * the webhook answers 500 and SendGrid delivers the batch again; the changes
 * SQS did take are dropped then as duplicates, or skipped by the worker as
 * already recorded.
 */
export async function enqueueMarketingConsentChanges(
  changes: MarketingConsentChange[],
): Promise<void> {
  for (let i = 0; i < changes.length; i += SQS_BATCH_LIMIT) {
    const entries = changes.slice(i, i + SQS_BATCH_LIMIT).map((change, index) => {
      const message: MarketingConsentMessage = {
        email: change.email,
        optedIn: change.optedIn,
        at: change.at.toISOString(),
      };
      return {
        Id: String(index),
        MessageBody: JSON.stringify(message),
        MessageGroupId: getAddressGroupId(change.email),
        MessageDeduplicationId: getChangeDeduplicationId(message),
      };
    });

    const result = await sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: Resource.MarketingConsentQueue.url,
        Entries: entries,
      }),
    );
    if (result.Failed?.length) {
      const codes = result.Failed.map((failure) => failure.Code).join(', ');
      throw new Error(`SQS refused ${result.Failed.length} marketing consent changes: ${codes}`);
    }
  }
}

/** Read a change back from the body `enqueueMarketingConsentChanges` sent. */
export function parseMarketingConsentMessage(body: string): MarketingConsentChange {
  // Only enqueueMarketingConsentChanges writes to this queue, so the body is its message
  const message = JSON.parse(body) as MarketingConsentMessage;
  return { email: message.email, optedIn: message.optedIn, at: new Date(message.at) };
}

// SQS caps both ids at 128 characters of a limited alphabet, which an email
// address can exceed or fall outside, so each is a hash. The address is
// lowercased for the group because SendGrid and Attio match it without case.
function getAddressGroupId(email: string): string {
  return hash(email.toLowerCase());
}

function getChangeDeduplicationId(message: MarketingConsentMessage): string {
  return hash(`${message.email.toLowerCase()}|${message.optedIn}|${message.at}`);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
