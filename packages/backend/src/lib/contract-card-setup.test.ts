import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sstResourceMock } from '../test/sst-resource-mock.ts';
import {
  checkoutParams,
  completeContractCardSetup,
  startContractCardSetup,
  type CardSetupStripe,
  type CheckoutSessionShape,
} from './contract-card-setup.ts';
import {
  CARD_SETUP_CONSENT,
  cardSetupLink,
  signCardSetupToken,
  verifyCardSetupToken,
} from './contract-card-setup-token.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';

vi.mock('sst', () => sstResourceMock());

const mockCheckoutCreate = vi.fn();

vi.mock('../lib/stripe-client.ts', () => ({
  getStripeClient: () => ({
    checkout: { sessions: { create: (...args: unknown[]) => mockCheckoutCreate(...args) } },
    setupIntents: { retrieve: vi.fn() },
    paymentMethods: { retrieve: vi.fn() },
    customers: { update: vi.fn() },
  }),
}));

vi.mock('../lib/ddb-client.ts', () => ({
  getDynamoClient: () => new DynamoDBClient({}),
}));

import { handler } from '../handlers/contract-card-setup.ts';

const SECRET = 'test-card-setup-token-key';
const NOW = new Date('2026-12-15T18:00:00.000Z');
const TABLE = 'BillingTable';

const ddb = mockClient(DynamoDBClient);

describe('contract card setup', () => {
  const items = new Map<string, Record<string, unknown>>();
  const calls: { name: string; args: unknown[] }[] = [];
  let sessionIds: string[];

  const stripe: CardSetupStripe = {
    checkout: {
      sessions: {
        create: async (params) => {
          calls.push({ name: 'checkout.sessions.create', args: [params] });
          const id = sessionIds.shift() ?? 'cs_new';
          return { id, url: `https://checkout.stripe.test/${id}` };
        },
      },
    },
    setupIntents: {
      retrieve: async (id) => {
        calls.push({ name: 'setupIntents.retrieve', args: [id] });
        return {
          id,
          status: 'succeeded',
          customer: 'cus_any',
          payment_method: 'pm_saved',
        };
      },
    },
    paymentMethods: {
      retrieve: async (id) => {
        calls.push({ name: 'paymentMethods.retrieve', args: [id] });
        return { id, type: 'card', customer: 'cus_any', card: { exp_month: 12, exp_year: 2030 } };
      },
    },
  };

  beforeEach(() => {
    items.clear();
    calls.length = 0;
    sessionIds = ['cs_one', 'cs_two'];
    process.env.WEBSITE_URL = 'https://console.test.invalid';
    stripe.setupIntents.retrieve = async (id) => {
      calls.push({ name: 'setupIntents.retrieve', args: [id] });
      return { id, status: 'succeeded', customer: 'cus_any', payment_method: 'pm_saved' };
    };
    stripe.paymentMethods.retrieve = async (id) => {
      calls.push({ name: 'paymentMethods.retrieve', args: [id] });
      return { id, type: 'card', customer: 'cus_any', card: { exp_month: 12, exp_year: 2030 } };
    };
    mockCheckoutCreate.mockReset();
    ddb.reset();
    ddb.on(GetItemCommand).callsFake((input) => {
      const item = items.get(itemKey(input.Key?.pk?.S, input.Key?.sk?.S));
      return item ? { Item: marshall(item, { removeUndefinedValues: true }) } : {};
    });
    ddb.on(UpdateItemCommand).callsFake((input) => {
      const key = itemKey(input.Key?.pk?.S, input.Key?.sk?.S);
      const current = items.get(key);
      const values = unmarshall(input.ExpressionAttributeValues ?? {});
      const open =
        current?.state === 'previewed' ||
        current?.state === 'applying' ||
        current?.state === 'failed';
      const sessions = Array.isArray(current?.cardSetupSessionIds)
        ? current.cardSetupSessionIds
        : [];
      const sameSession =
        !input.ConditionExpression?.includes('cardSetupSessionIds') ||
        sessions.includes(values[':session']);
      const alreadySaved =
        input.ConditionExpression?.includes('attribute_not_exists(cardPaymentMethodId)') &&
        current?.cardPaymentMethodId !== undefined;
      const hashMismatch =
        input.ConditionExpression?.includes('previewHash = :hash') &&
        current?.previewHash !== values[':hash'];
      if (!current || !open || !sameSession || alreadySaved || hashMismatch) {
        throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
      }
      const notedSessions = input.UpdateExpression?.includes('cardSetupSessionIds')
        ? [...sessions, values[':session']]
        : sessions;
      items.set(key, {
        ...current,
        ...(input.UpdateExpression?.includes('cardSetupSessionId')
          ? { cardSetupSessionId: values[':session'], cardSetupSessionIds: notedSessions }
          : {}),
        ...(values[':pm'] ? { cardPaymentMethodId: values[':pm'] } : {}),
        updatedAt: values[':now'],
      });
      return {};
    });
    seed();
  });

  it('creates a fresh Checkout session on each click and does not start a subscription', async () => {
    const first = await startContractCardSetup(startInput(token()));
    const second = await startContractCardSetup(startInput(token()));

    expect(first).toBe('https://checkout.stripe.test/cs_one');
    expect(second).toBe('https://checkout.stripe.test/cs_two');
    expect(calls.map((call) => call.name)).toStrictEqual([
      'checkout.sessions.create',
      'checkout.sessions.create',
    ]);
    expect(stored().cardSetupSessionId).toBe('cs_two');
    expect(calls[0]?.args[0]).toStrictEqual(
      checkoutParams(tokenBody(), 'https://console.test.invalid'),
    );
    expect(calls[0]?.args[0]).not.toHaveProperty('customer_email');
    expect(calls[0]?.args[0]).not.toHaveProperty('customer_update');
    expect(calls[0]?.args[0]).not.toHaveProperty('payment_method_types');
  });

  it('does not write a customer email, including when that email is empty', async () => {
    const params = checkoutParams(tokenBody(), 'https://console.test.invalid');
    expect(params).not.toHaveProperty('customer_email');
    expect(params).not.toHaveProperty('customer_update');
    await startContractCardSetup(startInput(token()));
    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    expect(outcome).toMatchObject({ outcome: 'saved' });
    expect(calls.filter((call) => call.name === 'customers.update')).toStrictEqual([]);
  });

  it('puts the off-session consent on the Checkout page', () => {
    expect(checkoutParams(tokenBody(), 'https://console.test.invalid')).not.toHaveProperty(
      'payment_method_types',
    );
    expect(checkoutParams(tokenBody(), 'https://console.test.invalid')).toMatchObject({
      mode: 'setup',
      custom_text: { submit: { message: CARD_SETUP_CONSENT } },
      setup_intent_data: { usage: 'off_session' },
    });
    expect(CARD_SETUP_CONSENT).toContain('without you present');
    expect(CARD_SETUP_CONSENT).toContain('contract fees and overage');
  });

  it('saves the card from this session as the customer default and does not apply', async () => {
    await startContractCardSetup(startInput(token()));
    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });

    expect(outcome).toMatchObject({ outcome: 'saved' });
    expect(stored()).toMatchObject({ state: 'previewed', cardPaymentMethodId: 'pm_saved' });
    expect(calls.map((call) => call.name)).not.toContain('customers.update');
    expect(calls.map((call) => call.name)).not.toContain('subscriptions.create');
  });

  it('saves a card from an earlier session this conversion created', async () => {
    await startContractCardSetup(startInput(token()));
    await startContractCardSetup(startInput(token()));
    calls.length = 0;

    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_old'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });

    expect(outcome).toMatchObject({ outcome: 'saved' });
    expect(stored().cardPaymentMethodId).toBe('pm_saved');
    expect(calls.map((call) => call.name)).not.toContain('customers.update');
  });

  it('alerts when a completion is not one of this conversion’s sessions', async () => {
    await startContractCardSetup(startInput(token()));
    calls.length = 0;
    const outcome = await completeContractCardSetup({
      session: session('cs_unknown', 'seti_unknown'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    expect(outcome).toMatchObject({ outcome: 'ignored', alert: true, reason: 'unknown_session' });
    expect(stored().cardPaymentMethodId).toBeUndefined();
  });

  it('ignores a setup intent that did not succeed as a card for this customer', async () => {
    await startContractCardSetup(startInput(token()));
    calls.length = 0;
    stripe.setupIntents.retrieve = async (id) => {
      calls.push({ name: 'setupIntents.retrieve', args: [id] });
      return { id, status: 'requires_payment_method', customer: 'cus_any', payment_method: null };
    };

    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });

    expect(outcome).toMatchObject({ outcome: 'ignored', alert: true });
    expect(calls.map((call) => call.name)).toStrictEqual(['setupIntents.retrieve']);
  });

  it('ignores a payment method that is not a card', async () => {
    await startContractCardSetup(startInput(token()));
    calls.length = 0;
    stripe.paymentMethods.retrieve = async (id) => {
      calls.push({ name: 'paymentMethods.retrieve', args: [id] });
      return { id, type: 'us_bank_account', customer: 'cus_any' };
    };

    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });

    expect(outcome).toMatchObject({ outcome: 'ignored', alert: true, reason: 'unusable_card' });
    expect(calls.map((call) => call.name)).not.toContain('customers.update');
  });

  it('treats a second completion of the same session as saved', async () => {
    await startContractCardSetup(startInput(token()));
    const first = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    const second = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    expect(first).toMatchObject({ outcome: 'saved' });
    expect(second).toMatchObject({ outcome: 'saved' });
    expect(stored().cardPaymentMethodId).toBe('pm_saved');
  });

  it('ignores a known session after the preview hash changes', async () => {
    await startContractCardSetup(startInput(token()));
    Object.assign(stored(), { previewHash: 'other-hash' });
    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    expect(outcome).toMatchObject({ outcome: 'ignored', alert: true, reason: 'preview_revised' });
    expect(stored().cardPaymentMethodId).toBeUndefined();
  });

  it('refuses a new session after a card is saved', async () => {
    await startContractCardSetup(startInput(token()));
    await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    await expect(startContractCardSetup(startInput(token()))).rejects.toMatchObject({
      code: 'card_already_saved',
    });
  });

  it('ignores completion while the card switch is off', async () => {
    await startContractCardSetup(startInput(token()));
    calls.length = 0;
    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: false,
    });
    expect(outcome).toMatchObject({
      outcome: 'ignored',
      alert: false,
      reason: 'card_conversion_off',
    });
    expect(calls).toStrictEqual([]);
    expect(stored().cardPaymentMethodId).toBeUndefined();
  });

  it('ignores a completion after the preview has expired', async () => {
    await startContractCardSetup(startInput(token()));
    Object.assign(stored(), { previewExpiresAt: '2026-12-15T17:00:00.000Z' });
    calls.length = 0;
    const outcome = await completeContractCardSetup({
      session: session('cs_one', 'seti_one'),
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    });
    expect(outcome).toMatchObject({ outcome: 'ignored', alert: true, reason: 'preview_expired' });
    expect(calls).toStrictEqual([]);
  });

  it('ties the card link lifetime to the preview', () => {
    const record = stored() as unknown as ConversionRecord;
    record.previewExpiresAt = '2026-12-15T19:00:00.000Z';
    const link = cardSetupLink({
      secret: SECRET,
      baseUrl: 'https://console.test.invalid',
      enabled: true,
      record,
      now: NOW,
    });
    const token = new URL(link ?? '').searchParams.get('token') ?? '';
    expect(verifyCardSetupToken(token, SECRET, NOW)?.exp).toBe(
      Math.floor(Date.parse('2026-12-15T19:00:00.000Z') / 1000),
    );
    record.previewExpiresAt = '2026-12-15T17:00:00.000Z';
    expect(
      cardSetupLink({
        secret: SECRET,
        baseUrl: 'https://console.test.invalid',
        enabled: true,
        record,
        now: NOW,
      }),
    ).toBeNull();
  });

  it('refuses to sign a token when the secret is blank or unset', () => {
    expect(() => signCardSetupToken(tokenBody(), '')).toThrow('Card setup is not available.');
    expect(() => signCardSetupToken(tokenBody(), 'unset')).toThrow('Card setup is not available.');
    expect(() => signCardSetupToken(tokenBody(), '  unset  ')).toThrow(
      'Card setup is not available.',
    );
  });

  it('refuses an expired or altered token before Stripe', async () => {
    const expired = signCardSetupToken(
      { ...tokenBody(), exp: Math.floor(NOW.getTime() / 1000) - 1 },
      SECRET,
    );
    await expect(startContractCardSetup(startInput(expired))).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(startContractCardSetup(startInput(`${token()}x`))).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(calls).toStrictEqual([]);
  });

  it.each(['succeeded', 'closed', 'abandoned', 'superseded'])(
    'refuses a token when the conversion is %s',
    async (state) => {
      seed({ state });
      await expect(startContractCardSetup(startInput(token()))).rejects.toMatchObject({
        code: 'conversion_in_progress',
      });
      expect(calls).toStrictEqual([]);
    },
  );

  it('refuses the card page when conversion is not configured', async () => {
    process.env.CONTRACT_CARD_CONVERSION_ENABLED = 'true';
    delete process.env.CONTRACT_CONVERSION_CONFIGURED;
    const result = (await handler(
      event({ token: 'any-token' }),
    )) as APIGatewayProxyStructuredResultV2;
    expect(result).toMatchObject({ statusCode: 400 });
    expect(String(result.body)).toContain('Card setup is not available.');
  });

  it('serves the card page with the switch on without the conversion key', async () => {
    const { Resource } = await import('sst');
    // The mock is a proxy. The generated Resource type marks every key as present.
    const bag = Resource as unknown as Record<string, unknown>;
    const previous = bag.ContractConversionStripeKey;
    delete bag.ContractConversionStripeKey;
    process.env.CONTRACT_CARD_CONVERSION_ENABLED = 'true';
    process.env.CONTRACT_CONVERSION_CONFIGURED = 'true';
    try {
      const result = (await handler(postEvent('not-a-token'))) as APIGatewayProxyStructuredResultV2;
      expect(result).toMatchObject({ statusCode: 400 });
      expect(String(result.body)).not.toContain('Card setup is not available.');
    } finally {
      bag.ContractConversionStripeKey = previous;
    }
  });

  it('answers the return page without saving a card', async () => {
    // The handler returns the structured result. The type also allows a raw string.
    const saved = (await handler(event({ result: 'saved' }))) as APIGatewayProxyStructuredResultV2;
    const cancelled = (await handler(
      event({ result: 'cancelled' }),
    )) as APIGatewayProxyStructuredResultV2;

    expect(saved).toMatchObject({ statusCode: 200 });
    expect(String(saved.body)).toContain('once that confirmation arrives');
    expect(String(saved.body)).not.toContain('Your card is saved');
    expect(cancelled).toMatchObject({ statusCode: 200 });
    expect(String(cancelled.body)).toContain('No card was saved');
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it('shows a confirm page and creates the Checkout session only on POST', async () => {
    mockCheckoutCreate.mockResolvedValue({
      id: 'cs_click',
      url: 'https://checkout.stripe.test/cs_click',
    });
    const liveToken = signCardSetupToken(
      { ...tokenBody(), exp: Math.floor(Date.now() / 1000) + 3600 },
      SECRET,
    );

    process.env.CONTRACT_CARD_CONVERSION_ENABLED = 'true';
    process.env.CONTRACT_CONVERSION_CONFIGURED = 'true';
    const shown = (await handler(event({ token: liveToken }))) as APIGatewayProxyStructuredResultV2;
    expect(shown.statusCode).toBe(200);
    expect(String(shown.body)).toContain(CARD_SETUP_CONSENT);
    expect(String(shown.body)).toContain('<form method="post"');
    expect(mockCheckoutCreate).not.toHaveBeenCalled();

    const result = await handler(postEvent(liveToken));

    expect(result).toMatchObject({
      statusCode: 302,
      headers: { Location: 'https://checkout.stripe.test/cs_click' },
    });
    expect(mockCheckoutCreate).toHaveBeenCalledOnce();
    expect(mockCheckoutCreate.mock.calls[0]?.[0]).not.toHaveProperty('customer_email');
  });

  function startInput(value: string) {
    return {
      token: value,
      secret: SECRET,
      baseUrl: 'https://console.test.invalid',
      now: NOW,
      dynamo: new DynamoDBClient({}),
      billingTableName: TABLE,
      stripe,
      enabled: true,
    };
  }

  function seed(overrides: Record<string, unknown> = {}) {
    items.set('ORG#any-org|CONTRACT_CONVERSION#cc_any', {
      pk: 'ORG#any-org',
      sk: 'CONTRACT_CONVERSION#cc_any',
      orgId: 'any-org',
      conversionId: 'cc_any',
      state: 'previewed',
      previewHash: 'preview-hash',
      material: {
        snapshot: { storedStripeCustomerId: 'cus_any' },
        terms: { collectionMethod: 'charge_automatically' },
        extras: { billingEmail: 'ap@example.com' },
        card: { held: true },
      },
      ...overrides,
    });
  }

  function stored(): Record<string, unknown> {
    return items.get('ORG#any-org|CONTRACT_CONVERSION#cc_any') ?? {};
  }
});

function token(): string {
  return signCardSetupToken(tokenBody(), SECRET);
}

function tokenBody() {
  return {
    purpose: 'save_card' as const,
    orgId: 'any-org',
    customerId: 'cus_any',
    recipient: 'ap@example.com',
    conversionId: 'cc_any',
    previewHash: 'preview-hash',
    exp: Math.floor(NOW.getTime() / 1000) + 3600,
  };
}

function session(id: string, setupIntentId: string): CheckoutSessionShape {
  return {
    id,
    mode: 'setup',
    customer: 'cus_any',
    setup_intent: setupIntentId,
    metadata: {
      purpose: 'save_card',
      orgId: 'any-org',
      filone_conversion_id: 'cc_any',
      recipient: 'ap@example.com',
      previewHash: 'preview-hash',
    },
  };
}

function postEvent(token: string): APIGatewayProxyEventV2 {
  return {
    queryStringParameters: { token },
    requestContext: { http: { method: 'POST' } },
    body: `token=${encodeURIComponent(token)}`,
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

function event(query: Record<string, string>): APIGatewayProxyEventV2 {
  // The handler reads only the query string.
  return { queryStringParameters: query } as APIGatewayProxyEventV2;
}

function itemKey(pk: string | undefined, sk: string | undefined): string {
  return `${pk}|${sk}`;
}
