import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

// A key pair made for this file, standing in for SendGrid's.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PUBLIC_KEY_BASE64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const webhookPublicKey = { value: PUBLIC_KEY_BASE64 };
vi.mock('sst', () =>
  sstResourceMock({
    SendGridWebhookPublicKey: webhookPublicKey,
    SendGridMarketingGroupId: { value: '42' },
  }),
);

const mockEnqueueMarketingConsentChanges = vi.fn();
vi.mock('../lib/marketing-consent-queue.ts', () => ({
  enqueueMarketingConsentChanges: (...args: unknown[]) =>
    mockEnqueueMarketingConsentChanges(...args),
}));

import { getMarketingConsentChange, handler } from './sendgrid-webhook.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const TIMESTAMP = '1765368000';

/** A webhook delivery of `events`, signed with the test key unless told otherwise. */
function buildDelivery(
  events: unknown,
  signature: string | null = signBody(TIMESTAMP, JSON.stringify(events)),
  timestamp = TIMESTAMP,
): APIGatewayProxyEventV2 {
  const headers: Record<string, string> = {
    'x-twilio-email-event-webhook-timestamp': timestamp,
  };
  if (signature !== null) headers['x-twilio-email-event-webhook-signature'] = signature;
  return {
    headers,
    body: JSON.stringify(events),
    isBase64Encoded: false,
  } as APIGatewayProxyEventV2;
}

function signBody(timestamp: string, body: string): string {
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
  mockEnqueueMarketingConsentChanges.mockResolvedValue(undefined);
  process.env.FILONE_STAGE = Stage.Production;
  webhookPublicKey.value = PUBLIC_KEY_BASE64;
  // Deliveries are checked against the clock, so it stands at the delivery's time
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Number(TIMESTAMP) * 1000);
});

afterEach(() => {
  process.env.FILONE_STAGE = ORIGINAL_STAGE;
  vi.useRealTimers();
});

describe('sendgrid-webhook handler', () => {
  it.each([
    { when: 'more than a day old', offsetSeconds: -26 * 60 * 60 },
    { when: 'more than a day ahead', offsetSeconds: 26 * 60 * 60 },
  ])('refuses a signed delivery $when and queues nothing', async ({ offsetSeconds }) => {
    const body = JSON.stringify([unsubscribe]);
    const timestamp = String(Number(TIMESTAMP) + offsetSeconds);

    const result = await handler(
      buildDelivery([unsubscribe], signBody(timestamp, body), timestamp),
    );

    expect(result).toStrictEqual({
      statusCode: 400,
      body: JSON.stringify({ message: 'Delivery too old' }),
    });
    expect(mockEnqueueMarketingConsentChanges).not.toHaveBeenCalled();
  });

  it('accepts a signed delivery SendGrid retried within the day', async () => {
    const body = JSON.stringify([unsubscribe]);
    const timestamp = String(Number(TIMESTAMP) - 23 * 60 * 60);

    const result = await handler(
      buildDelivery([unsubscribe], signBody(timestamp, body), timestamp),
    );

    expect(result).toMatchObject({ statusCode: 200 });
  });

  it('queues a marketing unsubscribe at the time of the event', async () => {
    const result = await handler(buildDelivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 200 });
    expect(mockEnqueueMarketingConsentChanges).toHaveBeenCalledWith([
      { email: 'any@example.com', optedIn: false, at: new Date(1765368000 * 1000) },
    ]);
  });

  it('queues only the marketing consent changes of a mixed batch', async () => {
    const resubscribe = { ...unsubscribe, event: 'group_resubscribe', email: 'other@example.com' };

    await handler(
      buildDelivery([unsubscribe, { ...unsubscribe, event: 'delivered' }, resubscribe]),
    );

    expect(mockEnqueueMarketingConsentChanges).toHaveBeenCalledWith([
      { email: 'any@example.com', optedIn: false, at: new Date(1765368000 * 1000) },
      { email: 'other@example.com', optedIn: true, at: new Date(1765368000 * 1000) },
    ]);
  });

  it('drops a marketing group event that has no timestamp', async () => {
    const { timestamp: _timestamp, ...untimed } = unsubscribe;

    await handler(buildDelivery([untimed, { ...unsubscribe, email: 'other@example.com' }]));

    expect(mockEnqueueMarketingConsentChanges).toHaveBeenCalledWith([
      { email: 'other@example.com', optedIn: false, at: new Date(1765368000 * 1000) },
    ]);
  });

  it('refuses a delivery without a signature and queues nothing', async () => {
    const result = await handler(buildDelivery([unsubscribe], null));

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Missing SendGrid signature headers' }),
    });
    expect(mockEnqueueMarketingConsentChanges).not.toHaveBeenCalled();
  });

  it('refuses a delivery whose body was changed after signing', async () => {
    // Signed over a different body than the one delivered.
    const result = await handler(
      buildDelivery([unsubscribe], signBody(TIMESTAMP, JSON.stringify([{ event: 'open' }]))),
    );

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid signature' }),
    });
    expect(mockEnqueueMarketingConsentChanges).not.toHaveBeenCalled();
  });

  it('answers 500 and names the secret when the public key cannot be read', async () => {
    webhookPublicKey.value = 'any-wrong-value';
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await handler(buildDelivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 500 });
    expect(logError).toHaveBeenCalledWith(
      '[sendgrid-webhook] SendGridWebhookPublicKey is not a valid public key',
      { error: expect.any(Error) },
    );
    expect(mockEnqueueMarketingConsentChanges).not.toHaveBeenCalled();
  });

  it('queues the change from a body API Gateway sent as base64', async () => {
    const plain = buildDelivery([unsubscribe]);

    const result = await handler({
      ...plain,
      body: Buffer.from(plain.body ?? '').toString('base64'),
      isBase64Encoded: true,
    });

    expect(result).toMatchObject({ statusCode: 200 });
    expect(mockEnqueueMarketingConsentChanges).toHaveBeenCalledWith([
      { email: 'any@example.com', optedIn: false, at: new Date(1765368000 * 1000) },
    ]);
  });

  it('answers 404 on a stage with no SendGrid webhook', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    const result = await handler(buildDelivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 404 });
    expect(mockEnqueueMarketingConsentChanges).not.toHaveBeenCalled();
  });

  it('answers 500 so SendGrid delivers again when the changes cannot be queued', async () => {
    mockEnqueueMarketingConsentChanges.mockRejectedValue(new Error('any SQS failure'));

    const result = await handler(buildDelivery([unsubscribe]));

    expect(result).toMatchObject({ statusCode: 500 });
  });

  it('refuses a signed body that is not a list of events', async () => {
    const result = await handler(buildDelivery({ event: 'group_unsubscribe' }));

    expect(result).toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid event batch' }),
    });
  });
});

describe('getMarketingConsentChange', () => {
  it.each([
    { case: 'a resubscribe', event: { ...unsubscribe, event: 'group_resubscribe' }, optedIn: true },
    { case: 'an unsubscribe', event: unsubscribe, optedIn: false },
    {
      case: 'a group id sent as a string',
      event: { ...unsubscribe, asm_group_id: '42' },
      optedIn: false,
    },
    {
      case: 'an unsubscribe from all email, which names no group',
      event: { ...unsubscribe, event: 'unsubscribe', asm_group_id: undefined },
      optedIn: false,
    },
    {
      case: "an unsubscribe from all email sent from another group's email",
      event: { ...unsubscribe, event: 'unsubscribe', asm_group_id: 7 },
      optedIn: false,
    },
  ])('reads $case as a marketing choice', ({ event, optedIn }) => {
    expect(getMarketingConsentChange(event, '42')).toStrictEqual({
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
    expect(getMarketingConsentChange(event, '42')).toBeUndefined();
  });
});
