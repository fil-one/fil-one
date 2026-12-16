// Public card setup for a contract conversion. No console login.
//
// The token is the only authorization, and it can only save a card. GET shows
// a confirm page. POST creates a new Stripe Checkout session in setup mode.
// The return page does not save the card: checkout.session.completed does,
// after Stripe has signed the event, and it does not change the customer
// email or the customer's default card. This route uses the app Stripe key.
// The scopes that key needs are Checkout Sessions write, SetupIntents read,
// and PaymentMethods read. The conversion key is not used and is not linked.

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { Resource } from 'sst';
import { CARD_SETUP_CONSENT } from '../lib/contract-card-setup-token.ts';
import {
  cardSetupStripe,
  isCardSetupRefusal,
  startContractCardSetup,
} from '../lib/contract-card-setup.ts';
import { getDynamoClient } from '../lib/ddb-client.ts';
import { getStripeClient } from '../lib/stripe-client.ts';

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const result = event.queryStringParameters?.result;
  if (result === 'saved' || result === 'cancelled') return resultPage(result);

  const token = tokenFrom(event);
  if (!token) return json(400, 'This link cannot save a card.');
  const secret = cardSetupSecret();
  if (!secret || !cardSetupReady(secret)) {
    return json(400, 'Card setup is not available.');
  }

  const method = event.requestContext?.http?.method ?? 'GET';
  if (method !== 'POST') return confirmPage(token);

  try {
    const url = await startContractCardSetup({
      token,
      secret,
      baseUrl: process.env.WEBSITE_URL ?? '',
      now: new Date(),
      dynamo: getDynamoClient(),
      billingTableName: Resource.BillingTable.name,
      stripe: cardSetupStripe(getStripeClient()),
      enabled: true,
    });
    return { statusCode: 302, headers: { Location: url } };
  } catch (error) {
    if (!isCardSetupRefusal(error)) throw error;
    return json(statusFor(error.code), error.message);
  }
}

function cardSetupEnabled(): boolean {
  return process.env.CONTRACT_CARD_CONVERSION_ENABLED === 'true';
}

function cardSetupReady(secret: string | undefined): boolean {
  return cardSetupEnabled() && Boolean(secret) && Boolean(conversionSecret());
}

function conversionSecret(): string | undefined {
  const value = Resource.ContractConversionStripeKey.value?.trim();
  if (!value || value === 'unset') return undefined;
  return value;
}

function cardSetupSecret(): string | undefined {
  const value = Resource.ContractCardSetupTokenKey.value?.trim();
  if (!value || value === 'unset') return undefined;
  return value;
}

function tokenFrom(event: APIGatewayProxyEventV2): string | undefined {
  const query = event.queryStringParameters?.token;
  if (query) return query;
  if (!event.body) return undefined;
  const body = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  if (body.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as { token?: unknown };
      return typeof parsed.token === 'string' ? parsed.token : undefined;
    } catch {
      return undefined;
    }
  }
  return new URLSearchParams(body).get('token') ?? undefined;
}

function confirmPage(token: string): APIGatewayProxyResultV2 {
  const escaped = token.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body:
      '<!doctype html><title>Fil One</title>' +
      `<p>${CARD_SETUP_CONSENT}</p>` +
      '<form method="post" action="/api/billing/contract-card-setup">' +
      `<input type="hidden" name="token" value="${escaped}">` +
      '<button type="submit">Save card</button></form>',
  };
}

function resultPage(result: 'saved' | 'cancelled'): APIGatewayProxyResultV2 {
  const message =
    result === 'saved'
      ? 'Stripe is confirming the card. It is saved once that confirmation arrives. You can close this page.'
      : 'No card was saved. The link from Fil One still works.';
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: `<!doctype html><title>Fil One</title><p>${message}</p>`,
  };
}

function json(statusCode: number, message: string): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  };
}

function statusFor(code: string): number {
  if (code === 'conversion_not_found') return 404;
  if (code === 'conversion_in_progress') return 409;
  if (code === 'outcome_uncertain') return 502;
  return 400;
}
