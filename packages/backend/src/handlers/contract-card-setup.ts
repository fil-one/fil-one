// Public card setup for a contract conversion. No console login.
//
// The token is the only authorization, and it can only save a card. Each
// request creates a new Stripe Checkout session in setup mode. The return
// page does not save the card: checkout.session.completed does, after Stripe
// has signed the event. This route uses the app Stripe key. The scopes that
// key needs are Checkout Sessions write, SetupIntents read, PaymentMethods
// read, and Customers write. The conversion key is not used and is not linked.

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { Resource } from 'sst';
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

  const token = event.queryStringParameters?.token;
  if (!token) return json(400, 'This link cannot save a card.');

  try {
    const url = await startContractCardSetup({
      token,
      secret: Resource.ContractCardSetupTokenKey.value,
      baseUrl: process.env.WEBSITE_URL ?? '',
      now: new Date(),
      dynamo: getDynamoClient(),
      billingTableName: Resource.BillingTable.name,
      stripe: cardSetupStripe(getStripeClient()),
    });
    return { statusCode: 302, headers: { Location: url } };
  } catch (error) {
    if (!isCardSetupRefusal(error)) throw error;
    return json(statusFor(error.code), error.message);
  }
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
