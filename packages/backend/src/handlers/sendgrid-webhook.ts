import { createPublicKey, verify } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { recordMarketingConsent } from '../lib/marketing-consent.ts';
import { isSendGridMarketingEnabled } from '../lib/sendgrid-marketing.ts';

/**
 * SendGrid Event Webhook handler, with no auth middleware: SendGrid's signature
 * is the request's whole authentication.
 *
 * Someone who unsubscribes through the link in a marketing email, or
 * resubscribes on SendGrid's preference page, changes their suppression in the
 * marketing group without the console seeing it. SendGrid reports the change
 * here, and Attio records it as it does a change made with the console toggle.
 * SendGrid has already applied the change, so nothing here sends or stops
 * email.
 *
 * Only staging and production have the verification key and the group.
 */

const SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature';
const TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp';

/** A change to someone's suppression in the marketing group. */
interface MarketingGroupChange {
  email: string;
  optedIn: boolean;
  at: Date;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const signature = event.headers[SIGNATURE_HEADER];
  const timestamp = event.headers[TIMESTAMP_HEADER];
  if (!signature || !timestamp) {
    return response(400, 'Missing SendGrid signature headers');
  }

  if (!isSendGridMarketingEnabled()) {
    return response(404, 'This stage takes no SendGrid events');
  }

  // The signature covers the body's raw bytes, so it is checked before parsing.
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64')
    : Buffer.from(event.body ?? '', 'utf8');
  const { Resource } = await import('sst');
  if (!isValidSignature(Resource.SendGridWebhookPublicKey.value, signature, timestamp, rawBody)) {
    console.warn('[sendgrid-webhook] Signature verification failed');
    return response(400, 'Invalid signature');
  }

  let events: unknown;
  try {
    events = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return response(400, 'Invalid event batch');
  }
  if (!Array.isArray(events)) {
    return response(400, 'Invalid event batch');
  }

  const changes = events.flatMap(
    (e: unknown) => getMarketingGroupChange(e, Resource.SendGridMarketingGroupId.value) ?? [],
  );

  // A failure answers 500 so SendGrid delivers the batch again. Writing a
  // change twice is harmless: it records the event's own time, not the time it
  // arrived.
  try {
    for (const change of changes) {
      await recordMarketingConsent(change);
    }
  } catch (err) {
    console.error('[sendgrid-webhook] Attio consent record failed', { error: err });
    return response(500, 'Could not record the events');
  }

  console.log('[sendgrid-webhook] Recorded marketing consent changes', {
    received: events.length,
    recorded: changes.length,
  });
  return { statusCode: 200, body: JSON.stringify({ received: true }) };
}

/**
 * The marketing consent change an event reports, or undefined for any other
 * event: another type (a delivery, an open), another unsubscribe group, or one
 * missing the address.
 */
export function getMarketingGroupChange(
  event: unknown,
  marketingGroupId: string,
): MarketingGroupChange | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const { event: type, email, timestamp, asm_group_id: groupId } = event as Record<string, unknown>;

  if (type !== 'group_unsubscribe' && type !== 'group_resubscribe') return undefined;
  if (String(groupId) !== marketingGroupId) return undefined;
  if (typeof email !== 'string' || email === '') return undefined;

  // Unix seconds. SendGrid's reference types it as a string, its examples as a
  // number; an event without one is dated on arrival.
  const seconds = Number(timestamp);
  return {
    email,
    optedIn: type === 'group_resubscribe',
    at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
  };
}

/**
 * SendGrid signs the timestamp header followed by the raw body with ECDSA over
 * SHA-256. The verification key SendGrid shows in its webhook settings is the
 * base64 of a DER-encoded public key, and the signature is the base64 of a DER
 * signature, which is Node's default encoding for ECDSA.
 */
export function isValidSignature(
  publicKeyBase64: string,
  signatureBase64: string,
  timestamp: string,
  rawBody: Buffer,
): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return verify(
      'sha256',
      Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]),
      key,
      Buffer.from(signatureBase64, 'base64'),
    );
  } catch {
    return false;
  }
}

function response(statusCode: number, message: string): APIGatewayProxyResultV2 {
  return { statusCode, body: JSON.stringify({ message }) };
}
