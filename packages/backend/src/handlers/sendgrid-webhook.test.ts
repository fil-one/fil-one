import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

// A key pair made for this file, standing in for SendGrid's.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PUBLIC_KEY_BASE64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

vi.mock('sst', () =>
  sstResourceMock({
    SendGridWebhookPublicKey: { value: PUBLIC_KEY_BASE64 },
    SendGridMarketingGroupId: { value: '42' },
  }),
);

const mockRecordMarketingConsent = vi.fn();
vi.mock('../lib/marketing-consent.ts', () => ({
  recordMarketingConsent: (...args: unknown[]) => mockRecordMarketingConsent(...args),
}));

import { getMarketingGroupChange, handler } from './sendgrid-webhook.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const TIMESTAMP = '1765368000';

/** A webhook delivery of `events`, signed with the test key unless told otherwise. */
function delivery(
  events: unknown,
  signature: string | null = signedBy(TIMESTAMP, JSON.stringify(events)),
): APIGatewayProxyEventV2 {
  const headers: Record<string, string> = {
    'x-twilio-email-event-webhook-timestamp': TIMESTAMP,
  };
  if (signature !== null) headers['x-twilio-email-event-webhook-signature'] = signature;
  return {
    headers,
    body: JSON.stringify(events),
    isBase64Encoded: false,
  } as APIGatewayProxyEventV2;
}

function signedBy(timestamp: string, body: string): string {
  return sign('sha256', Buffer.from(timestamp + body), privateKey).toString('base64');
}

const unsubscribe = {
  event: 'group_unsubscribe',
  email: 'any@example.com',
  timestamp: 1765368000,
  asm_group_id: 42,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mockRecordMarketingConsent.mockResolvedValue(undefined);
  process.env.FILONE_STAGE = Stage.Production;
});

afterEach(() => {
  process.env.FILONE_STAGE = ORIGINAL_STAGE;
});

describe('sendgrid-webhook handler', () => {
  it('records a marketing unsubscribe in Attio at the time of the event', async () => {
    const result = await handler(delivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 200 });
    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: 'any@example.com',
      optedIn: false,
      at: new Date(1765368000 * 1000),
    });
  });

  it('refuses a delivery without a signature and records nothing', async () => {
    const result = await handler(delivery([unsubscribe], null));

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Missing SendGrid signature headers' }),
    });
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('refuses a delivery whose body was changed after signing', async () => {
    // Signed over a different body than the one delivered.
    const result = await handler(
      delivery([unsubscribe], signedBy(TIMESTAMP, JSON.stringify([{ event: 'open' }]))),
    );

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid signature' }),
    });
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('answers 404 on a stage with no SendGrid webhook', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    const result = await handler(delivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 404 });
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('answers 500 so SendGrid delivers again when Attio fails', async () => {
    mockRecordMarketingConsent.mockRejectedValue(new Error('any Attio failure'));

    const result = await handler(delivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 500 });
  });

  it('refuses a signed body that is not a list of events', async () => {
    const result = await handler(delivery({ event: 'group_unsubscribe' }));

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid event batch' }),
    });
  });
});

describe('getMarketingGroupChange', () => {
  it.each([
    { case: 'a resubscribe', event: { ...unsubscribe, event: 'group_resubscribe' }, optedIn: true },
    { case: 'an unsubscribe', event: unsubscribe, optedIn: false },
    {
      case: 'a group id sent as a string',
      event: { ...unsubscribe, asm_group_id: '42' },
      optedIn: false,
    },
  ])('reads $case of the marketing group', ({ event, optedIn }) => {
    expect(getMarketingGroupChange(event, '42')).toStrictEqual({
      email: 'any@example.com',
      optedIn,
      at: new Date(1765368000 * 1000),
    });
  });

  it.each([
    // Not a suppression change.
    { case: 'another event type', event: { ...unsubscribe, event: 'delivered' } },
    // Another unsubscribe group, such as a future product-updates group.
    { case: 'another group', event: { ...unsubscribe, asm_group_id: 7 } },
    // Nothing to record it against.
    { case: 'no address', event: { ...unsubscribe, email: undefined } },
    { case: 'a non-object', event: 'any-string' },
  ])('ignores $case', ({ event }) => {
    expect(getMarketingGroupChange(event, '42')).toBeUndefined();
  });
});
