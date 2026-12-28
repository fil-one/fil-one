// Records in Attio the marketing consent changes the SendGrid webhook queued
// (see lib/marketing-consent-queue.ts), one change per invocation. An error
// fails the delivery, and SQS retries it before parking it in the dead-letter
// queue. Recording a change twice is harmless: it writes the event's own time,
// and skips a time Attio already holds.

import type { SQSEvent } from 'aws-lambda';
import { recordMarketingConsent } from '../lib/marketing-consent.ts';
import { parseMarketingConsentMessage } from '../lib/marketing-consent-queue.ts';

export async function handler(event: SQSEvent): Promise<void> {
  // One message per invocation (batch size 1), so an error escaping this
  // handler returns exactly the failed change to the queue.
  for (const record of event.Records) {
    await recordMarketingConsent(parseMarketingConsentMessage(record.body));
  }
}
