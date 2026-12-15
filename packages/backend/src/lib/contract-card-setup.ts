// Checkout setup for a contract that is held until a card is saved.
//
// This uses the app Stripe key, not the conversion key. It creates a setup
// session and, on that session's completion, saves that session's card as the
// customer's invoice default. It does not activate, cancel, or charge, and it
// does not call apply. A completion for any session but the latest one is ignored.

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type Stripe from 'stripe';

import {
  CARD_SETUP_CONSENT,
  CARD_SETUP_PURPOSE,
  cardSetupRecipient,
  verifyCardSetupToken,
  type CardSetupToken,
} from './contract-card-setup-token.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

export interface CardSetupStripe {
  checkout: {
    sessions: {
      create(params: Record<string, unknown>): Promise<{ id: string; url: string | null }>;
    };
  };
  setupIntents: {
    retrieve(id: string): Promise<SetupIntentShape>;
  };
  paymentMethods: {
    retrieve(id: string): Promise<PaymentMethodShape>;
  };
  customers: {
    update(
      id: string,
      params: { invoice_settings: { default_payment_method: string } },
    ): Promise<unknown>;
  };
}

interface SetupIntentShape {
  id: string;
  status: string;
  customer: string | { id: string } | null;
  payment_method: string | { id: string } | null;
}

interface PaymentMethodShape {
  id: string;
  type: string;
  customer: string | { id: string } | null;
}

export interface CheckoutSessionShape {
  id: string;
  mode: string | null;
  customer: string | { id: string } | null;
  setup_intent: string | { id: string } | null;
  metadata: { [key: string]: string } | null;
}

export async function startContractCardSetup(input: {
  token: string;
  secret: string;
  baseUrl: string;
  now: Date;
  dynamo: DynamoDBClient;
  billingTableName: string;
  stripe: CardSetupStripe;
}): Promise<string> {
  const token = verifyCardSetupToken(input.token, input.secret, input.now);
  if (!token) refuseConversion('invalid_input', 'This link cannot save a card.');
  const record = await requireOpenHold(token, input);
  const session = await input.stripe.checkout.sessions.create(checkoutParams(token, input.baseUrl));
  if (!session.url)
    refuseConversion('outcome_uncertain', 'Stripe did not return a card setup page.');
  const noted = await conversionStore(input.dynamo, input.billingTableName).noteCardSetupSession({
    orgId: record.orgId,
    conversionId: record.conversionId,
    sessionId: session.id,
    now: input.now,
  });
  if (!noted)
    refuseConversion('conversion_in_progress', 'This conversion is no longer waiting for a card.');
  return session.url;
}

export async function completeContractCardSetup(input: {
  session: CheckoutSessionShape;
  now: Date;
  dynamo: DynamoDBClient;
  billingTableName: string;
  stripe: CardSetupStripe;
}): Promise<'saved' | 'ignored'> {
  if (input.session.mode !== 'setup') return 'ignored';
  if (input.session.metadata?.purpose !== CARD_SETUP_PURPOSE) return 'ignored';
  const orgId = input.session.metadata.orgId;
  const conversionId = input.session.metadata.filone_conversion_id;
  const customerId = idOf(input.session.customer);
  if (!orgId || !conversionId || !customerId) return 'ignored';
  const store = conversionStore(input.dynamo, input.billingTableName);
  const record = await store.get(orgId, conversionId);
  if (!record || record.cardSetupSessionId !== input.session.id) return 'ignored';
  if (record.material.snapshot.storedStripeCustomerId !== customerId) return 'ignored';
  if (record.material.terms.collectionMethod !== 'charge_automatically') return 'ignored';
  const paymentMethodId = await cardFromThisSession(input.session, customerId, input.stripe);
  if (!paymentMethodId) return 'ignored';
  const noted = await store.noteCardReady({
    orgId,
    conversionId,
    sessionId: input.session.id,
    paymentMethodId,
    now: input.now,
  });
  if (!noted) return 'ignored';
  await input.stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });
  return 'saved';
}

export function cardSetupStripe(stripe: Stripe): CardSetupStripe {
  return {
    checkout: {
      sessions: {
        create: (params) =>
          stripe.checkout.sessions.create(
            // The setup spec is built in this module. Stripe validates it.
            params as unknown as Stripe.Checkout.SessionCreateParams,
          ),
      },
    },
    setupIntents: { retrieve: (id) => stripe.setupIntents.retrieve(id) },
    paymentMethods: { retrieve: (id) => stripe.paymentMethods.retrieve(id) },
    customers: {
      update: (id, params) => stripe.customers.update(id, params),
    },
  };
}

export function checkoutParams(token: CardSetupToken, baseUrl: string): Record<string, unknown> {
  const base = baseUrl.replace(/\/$/, '');
  return {
    mode: 'setup',
    customer: token.customerId,
    payment_method_types: ['card'],
    custom_text: { submit: { message: CARD_SETUP_CONSENT } },
    success_url: `${base}/api/billing/contract-card-setup?result=saved`,
    cancel_url: `${base}/api/billing/contract-card-setup?result=cancelled`,
    metadata: sessionMetadata(token),
    setup_intent_data: { usage: 'off_session', metadata: sessionMetadata(token) },
  };
}

function sessionMetadata(token: CardSetupToken): Record<string, string> {
  return {
    purpose: CARD_SETUP_PURPOSE,
    orgId: token.orgId,
    filone_conversion_id: token.conversionId,
    recipient: token.recipient,
  };
}

async function requireOpenHold(
  token: CardSetupToken,
  input: { dynamo: DynamoDBClient; billingTableName: string },
): Promise<ConversionRecord> {
  const record = await conversionStore(input.dynamo, input.billingTableName).get(
    token.orgId,
    token.conversionId,
  );
  if (!record || record.orgId !== token.orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that link.');
  }
  if (record.material.snapshot.storedStripeCustomerId !== token.customerId) {
    refuseConversion('wrong_customer', 'This link is for a different customer.');
  }
  if (cardSetupRecipient(record) !== token.recipient) {
    refuseConversion('invalid_input', 'This link cannot save a card.');
  }
  if (record.material.terms.collectionMethod !== 'charge_automatically') {
    refuseConversion('card_required', 'This conversion does not save a card.');
  }
  if (record.state === 'succeeded' || record.state === 'closed') {
    refuseConversion('conversion_in_progress', 'This conversion is no longer waiting for a card.');
  }
  return record;
}

async function cardFromThisSession(
  session: CheckoutSessionShape,
  customerId: string,
  stripe: CardSetupStripe,
): Promise<string | undefined> {
  const setupIntentId = idOf(session.setup_intent);
  if (!setupIntentId) return undefined;
  const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
  if (setupIntent.id !== setupIntentId || setupIntent.status !== 'succeeded') return undefined;
  if (idOf(setupIntent.customer) !== customerId) return undefined;
  const paymentMethodId = idOf(setupIntent.payment_method);
  if (!paymentMethodId) return undefined;
  const method = await stripe.paymentMethods.retrieve(paymentMethodId);
  if (method.type !== 'card' || idOf(method.customer) !== customerId) return undefined;
  return method.id;
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
  return undefined;
}

export function isCardSetupRefusal(error: unknown): error is ContractConversionRefused {
  return error instanceof ContractConversionRefused;
}
