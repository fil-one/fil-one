import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import type { MarketingConsentChange } from '../lib/marketing-consent-queue.ts';
import { enqueueMarketingConsentChanges } from '../lib/marketing-consent-queue.ts';
import { isSendGridMarketingEnabled } from '../lib/sendgrid-marketing.ts';

/**
 * SendGrid Event Webhook handler, with no auth middleware: SendGrid's signature
 * is the request's whole authentication.
 *
 * Someone who unsubscribes through the link in a marketing email, or
 * resubscribes on SendGrid's preference page, changes their suppression in the
 * marketing group without the console seeing it. "Unsubscribe From All Emails"
 * on that page suppresses the address globally instead, which stops marketing
 * email too. SendGrid has already applied the change when it reports it here,
 * so this only gets it recorded in Attio, next to the choices made with the
 * console toggle.
 *
 * The handler only verifies the batch and queues its marketing consent changes;
 * a worker records each in Attio (jobs/marketing-consent-worker.ts). A batch
 * then never has to finish its Attio writes within one request, which a large
 * one could not, and SendGrid gives up retrying after 24 hours.
 *
 * Only staging and production have the verification key and the group.
 */

const SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature';
const TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp';

/**
 * How far a signed delivery's timestamp may be from now. SendGrid retries a
 * delivery for up to 24 hours; an hour more covers clock skew. Older or future
 * deliveries are refused, so a captured request cannot be replayed later.
 */
const DELIVERY_WINDOW_MS = 25 * 60 * 60 * 1000;

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const signature = event.headers[SIGNATURE_HEADER];
  const timestamp = event.headers[TIMESTAMP_HEADER];
  if (!signature || !timestamp) {
    return buildResponse(400, 'Missing SendGrid signature headers');
  }

  if (!isSendGridMarketingEnabled()) {
    return buildResponse(404, 'This stage takes no SendGrid events');
  }

  // The signature covers the body's raw bytes, so it is checked before parsing.
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64')
    : Buffer.from(event.body ?? '', 'utf8');
  const { Resource } = await import('sst');
  let publicKey: KeyObject;
  try {
    publicKey = parsePublicKey(Resource.SendGridWebhookPublicKey.value);
  } catch (err) {
    // Our secret is wrong, not the delivery: a 500 has SendGrid keep trying
    // while someone fixes it, where a 400 would look like a forged request.
    console.error('[sendgrid-webhook] SendGridWebhookPublicKey is not a valid public key', {
      error: err,
    });
    return buildResponse(500, 'Could not verify the signature');
  }
  if (!isValidSignature(publicKey, signature, timestamp, rawBody)) {
    console.warn('[sendgrid-webhook] Signature verification failed');
    return buildResponse(400, 'Invalid signature');
  }
  const deliveredAt = Number(timestamp) * 1000;
  if (!Number.isFinite(deliveredAt) || Math.abs(Date.now() - deliveredAt) > DELIVERY_WINDOW_MS) {
    console.warn('[sendgrid-webhook] Delivery outside the replay window', { timestamp });
    return buildResponse(400, 'Delivery too old');
  }

  let events: unknown;
  try {
    events = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return buildResponse(400, 'Invalid event batch');
  }
  if (!Array.isArray(events)) {
    return buildResponse(400, 'Invalid event batch');
  }

  const changes = events.flatMap(
    (e: unknown) => getMarketingConsentChange(e, Resource.SendGridMarketingGroupId.value) ?? [],
  );

  // A failure answers 500 so SendGrid delivers the batch again. Queuing a
  // change twice is harmless: SQS drops the duplicate, and the worker skips a
  // time Attio already holds.
  try {
    await enqueueMarketingConsentChanges(changes);
  } catch (err) {
    console.error('[sendgrid-webhook] Queuing marketing consent changes failed', { error: err });
    return buildResponse(500, 'Could not record the events');
  }

  console.log('[sendgrid-webhook] Queued marketing consent changes', {
    received: events.length,
    queued: changes.length,
  });
  return { statusCode: 200, body: JSON.stringify({ received: true }) };
}

/**
 * The marketing consent change an event reports, or undefined for any other
 * event: another type (a delivery, an open), another unsubscribe group, or one
 * missing the address. An unsubscribe from all email names no group and is an
 * opt-out from marketing too.
 */
export function getMarketingConsentChange(
  event: unknown,
  marketingGroupId: string,
): MarketingConsentChange | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  // Checked to be a non-null object above; its fields are each checked below
  const { event: type, email, timestamp, asm_group_id: groupId } = event as Record<string, unknown>;

  const isGroupChange = type === 'group_unsubscribe' || type === 'group_resubscribe';
  if (!isGroupChange && type !== 'unsubscribe') return undefined;
  if (isGroupChange && String(groupId) !== marketingGroupId) return undefined;
  if (typeof email !== 'string' || email === '') return undefined;

  // Unix seconds. SendGrid's reference types it as a string, its examples as a
  // number. An event without one is dropped: dated on arrival, a redelivery
  // would carry a new time, so it would queue again and could look newer than
  // a choice the person made since.
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    console.warn('[sendgrid-webhook] Dropped a marketing consent event with no timestamp', {
      type,
    });
    return undefined;
  }
  return { email, optedIn: type === 'group_resubscribe', at: new Date(seconds * 1000) };
}

/**
 * The verification key SendGrid shows in its webhook settings: the base64 of a
 * DER-encoded public key. Throws when the value is anything else.
 */
function parsePublicKey(publicKeyBase64: string): KeyObject {
  return createPublicKey({
    key: Buffer.from(publicKeyBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
}

/**
 * SendGrid signs the timestamp header followed by the raw body with ECDSA over
 * SHA-256. The signature is the base64 of a DER signature, which is Node's
 * default encoding for ECDSA.
 */
function isValidSignature(
  publicKey: KeyObject,
  signatureBase64: string,
  timestamp: string,
  rawBody: Buffer,
): boolean {
  try {
    return verify(
      'sha256',
      Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]),
      publicKey,
      Buffer.from(signatureBase64, 'base64'),
    );
  } catch {
    return false;
  }
}

function buildResponse(statusCode: number, message: string): APIGatewayProxyResultV2 {
  return { statusCode, body: JSON.stringify({ message }) };
}
