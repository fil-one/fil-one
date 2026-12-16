// Checkout setup for a contract that is held until a card is saved.
//
// This uses the app Stripe key, not the conversion key. It creates a setup
// session and, on completion, records that session's card. It does not set the
// customer's invoice default: that would let the old subscription charge the
// new card. Apply sets the default only after the old subscription is closed.
// A completion for any session this conversion created can save the card.
// Checkout is created on POST, after the confirm page. payment_method_types
// is omitted: the sandbox rejected it.

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type Stripe from 'stripe';

import { alertContractBillingIssue, ContractBillingAlertKind } from './contract-billing-alert.ts';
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
  card?: { exp_month: number; exp_year: number } | null;
}

export type CardSetupCompletion =
  | { outcome: 'saved' }
  | {
      outcome: 'ignored';
      alert: boolean;
      reason: string;
      orgId?: string;
      customerId?: string;
    };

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
  enabled: boolean;
}): Promise<string> {
  if (!input.enabled) {
    refuseConversion(
      'card_conversion_unproven',
      'Card setup stays off until the first-invoice hold is proven.',
    );
  }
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
    previewHash: record.previewHash,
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
  enabled: boolean;
}): Promise<CardSetupCompletion> {
  if (!input.enabled) return ignored('card_conversion_off', false);
  const ids = cardSessionIds(input.session);
  if ('outcome' in ids) return ids;
  const store = conversionStore(input.dynamo, input.billingTableName);
  const record = await store.get(ids.orgId, ids.conversionId);
  const rejected = rejectCardRecord(record, ids, input.session, input.now);
  if (rejected) return rejected;
  return saveCardFromSession(ids, input);
}

function cardSessionIds(
  session: CheckoutSessionShape,
): { orgId: string; conversionId: string; customerId: string } | CardSetupCompletion {
  if (session.mode !== 'setup') return ignored('not_setup', false);
  if (session.metadata?.purpose !== CARD_SETUP_PURPOSE) return ignored('not_card_setup', false);
  const orgId = session.metadata.orgId;
  const conversionId = session.metadata.filone_conversion_id;
  const customerId = idOf(session.customer);
  if (!orgId || !conversionId || !customerId) {
    return ignored('missing_metadata', true, {
      ...(orgId ? { orgId } : {}),
      ...(customerId ? { customerId } : {}),
    });
  }
  return { orgId, conversionId, customerId };
}

function rejectCardRecord(
  record: ConversionRecord | undefined,
  ids: { orgId: string; conversionId: string; customerId: string },
  session: CheckoutSessionShape,
  now: Date,
): CardSetupCompletion | undefined {
  const sessionId = session.id;
  const sessionPreviewHash = session.metadata?.previewHash;
  const known =
    record?.cardSetupSessionIds?.includes(sessionId) === true ||
    record?.cardSetupSessionId === sessionId;
  if (!record || !known) return ignored('unknown_session', true, ids);
  if (record.cardPaymentMethodId) return { outcome: 'saved' };
  if (sessionPreviewHash && sessionPreviewHash !== record.previewHash) {
    return ignored('preview_revised', true, ids);
  }
  if (previewExpired(record.previewExpiresAt, now)) return ignored('preview_expired', true, ids);
  if (record.material.snapshot.storedStripeCustomerId !== ids.customerId) {
    return ignored('wrong_customer', true, ids);
  }
  if (record.material.terms.collectionMethod !== 'charge_automatically') {
    return ignored('not_a_card_contract', true, ids);
  }
  return undefined;
}

async function saveCardFromSession(
  ids: { orgId: string; conversionId: string; customerId: string },
  input: {
    session: CheckoutSessionShape;
    now: Date;
    dynamo: DynamoDBClient;
    billingTableName: string;
    stripe: CardSetupStripe;
  },
): Promise<CardSetupCompletion> {
  const paymentMethodId = await cardFromThisSession(
    input.session,
    ids.customerId,
    input.stripe,
    input.now,
  );
  if (!paymentMethodId) return ignored('unusable_card', true, ids);
  const store = conversionStore(input.dynamo, input.billingTableName);
  const noted = await store.noteCardReady({
    orgId: ids.orgId,
    conversionId: ids.conversionId,
    sessionId: input.session.id,
    paymentMethodId,
    previewHash: input.session.metadata?.previewHash ?? '',
    now: input.now,
  });
  if (noted) return { outcome: 'saved' };
  const again = await store.get(ids.orgId, ids.conversionId);
  if (again?.cardPaymentMethodId) return { outcome: 'saved' };
  return ignored('card_already_recorded', true, ids);
}

function previewExpired(expiresAt: string | undefined, now: Date): boolean {
  if (!expiresAt) return false;
  return Date.parse(expiresAt) <= now.getTime();
}

function ignored(
  reason: string,
  alert: boolean,
  ids?: { orgId?: string; customerId?: string },
): CardSetupCompletion {
  return { outcome: 'ignored', alert, reason, ...ids };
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
    previewHash: token.previewHash,
  };
}

async function requireOpenHold(
  token: CardSetupToken,
  input: { dynamo: DynamoDBClient; billingTableName: string; now: Date },
): Promise<ConversionRecord> {
  const record = await conversionStore(input.dynamo, input.billingTableName).get(
    token.orgId,
    token.conversionId,
  );
  if (!record || record.orgId !== token.orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that link.');
  }
  if (token.previewHash !== record.previewHash) {
    refuseConversion('invalid_input', 'This link cannot save a card.');
  }
  if (!record.material.card.held) {
    refuseConversion('card_required', 'This conversion is not waiting for a card.');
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
  if (record.cardPaymentMethodId) {
    refuseConversion('card_already_saved', 'A card is already saved for this preview.');
  }
  if (
    record.state === 'succeeded' ||
    record.state === 'closed' ||
    record.state === 'abandoned' ||
    record.state === 'superseded'
  ) {
    refuseConversion('conversion_in_progress', 'This conversion is no longer waiting for a card.');
  }
  if (previewExpired(record.previewExpiresAt, input.now)) {
    refuseConversion(
      'preview_expired',
      'This preview has expired. Preview again before saving a card.',
    );
  }
  return record;
}

async function cardFromThisSession(
  session: CheckoutSessionShape,
  customerId: string,
  stripe: CardSetupStripe,
  now: Date,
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
  if (cardExpired(method.card, now)) return undefined;
  return method.id;
}

function cardExpired(
  card: { exp_month: number; exp_year: number } | null | undefined,
  now: Date,
): boolean {
  if (!card) return true;
  return now.getTime() >= Date.UTC(card.exp_year, card.exp_month, 1);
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

export async function recordCheckoutCardSetup(input: {
  session: Stripe.Checkout.Session;
  now: Date;
  dynamo: DynamoDBClient;
  billingTableName: string;
  stripe: CardSetupStripe;
  enabled: boolean;
}): Promise<void> {
  const completion = await completeContractCardSetup(input);
  if (completion.outcome !== 'ignored' || !completion.alert) return;
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.CardSetupIgnored,
    eventType: 'checkout.session.completed',
    ...(completion.orgId ? { orgId: completion.orgId } : {}),
    ...(completion.customerId ? { customerId: completion.customerId } : {}),
    reason: completion.reason,
  });
}

export function isCardSetupRefusal(error: unknown): error is ContractConversionRefused {
  return error instanceof ContractConversionRefused;
}
