// The card this conversion will charge, read again before a card conversion writes.
//
// A card saved at Checkout is attached to the customer and is not made the
// customer's invoice default until the old subscription has been closed out.
// Making it the default earlier would let the old trial or self-serve
// subscription charge it. Apply checks that the saved card, or the card the
// preview already showed, is an unexpired card owned by this customer.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { defaultPaymentMethodId } from './contract-conversion-load.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const CARD_REQUIRED = 'A card contract needs a card. It was not switched to an emailed invoice.';

export const CARD_CHANGED_NEXT =
  'Preview again and approve that preview before applying. Applying this preview again will not change the card.';

export async function assertUsableDefaultCard(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.terms.collectionMethod !== 'charge_automatically') return;
  if (!deps.cardConversionEnabled) {
    refuseConversion(
      'card_conversion_unproven',
      'Card contracts stay off until the first-invoice hold is proven. It was not switched to an emailed invoice.',
    );
  }
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const customer = await deps.stripe.customers.retrieve(customerId);
  if ('deleted' in customer && customer.deleted) {
    refuseConversion('card_required', CARD_REQUIRED);
  }
  refuseLegacySource(customer);
  const saved = record.cardPaymentMethodId;
  const live = defaultPaymentMethodId(customer);
  const methodId = saved ?? record.material.snapshot.defaultPaymentMethodId;
  if (!recordedIntentMatches(record, live)) {
    refuseUnprovenCard(record, live, saved, methodId);
  }
  if (!methodId) refuseConversion('card_required', CARD_REQUIRED);
  await assertAttachedCard(methodId, customerId, deps);
}

/** A fresh charge uses the card this conversion set, and no method pinned on the subscription. */
export async function assertReleaseCard(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.terms.collectionMethod !== 'charge_automatically') return;
  const customer = await deps.stripe.customers.retrieve(
    record.material.snapshot.storedStripeCustomerId,
  );
  if ('deleted' in customer && customer.deleted) {
    refuseConversion(
      'card_changed',
      `The customer default card changed before release. ${CARD_CHANGED_NEXT}`,
    );
  }
  refuseLegacySource(customer);
  const live = defaultPaymentMethodId(customer);
  if (!record.provenCardPaymentMethodId || live !== record.provenCardPaymentMethodId) {
    refuseConversion(
      'card_changed',
      `The customer default card changed before release. ${CARD_CHANGED_NEXT}`,
    );
  }
  await assertAttachedCard(
    record.provenCardPaymentMethodId,
    record.material.snapshot.storedStripeCustomerId,
    deps,
  );
  if (!record.stripeSubscriptionId) return;
  const subscription = await deps.stripe.subscriptions.retrieve(record.stripeSubscriptionId);
  const pinned = subscription.default_payment_method;
  const pinnedId = typeof pinned === 'string' ? pinned : pinned?.id;
  if (pinnedId) {
    refuseConversion(
      'card_changed',
      'The subscription has a payment method pinned. Release will not charge the customer default.',
    );
  }
  const source = subscription.default_source;
  const sourceId = typeof source === 'string' ? source : source?.id;
  if (sourceId) {
    refuseConversion(
      'legacy_card_source',
      'The subscription has a legacy default source. Remove that source before releasing this conversion.',
    );
  }
}

function refuseLegacySource(customer: Stripe.Customer | Stripe.DeletedCustomer): void {
  if ('deleted' in customer && customer.deleted) return;
  if (!customer.default_source) return;
  refuseConversion(
    'legacy_card_source',
    'The customer has a legacy default source. Remove that source before applying this conversion.',
  );
}

async function assertAttachedCard(
  methodId: string,
  customerId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const method = await deps.stripe.paymentMethods.retrieve(methodId);
  if (method.type !== 'card' || idOf(method.customer) !== customerId) {
    refuseConversion(
      'card_required',
      'The card is not an attached card owned by this customer. It was not switched to an emailed invoice.',
    );
  }
  if (cardExpired(method.card, deps.now)) {
    refuseConversion(
      'card_required',
      'The card is expired. It was not switched to an emailed invoice.',
    );
  }
}

function refuseUnprovenCard(
  record: ConversionRecord,
  live: string | null,
  saved: string | undefined,
  methodId: string | null,
): void {
  refuseProvenCard(record, live);
  refuseAddedDefault(
    record.material.snapshot.defaultPaymentMethodId,
    live,
    saved,
    cardDefaultProven(record, live),
  );
  if (record.material.card.held && !saved) refuseConversion('card_required', CARD_REQUIRED);
  if (!methodId) refuseConversion('card_required', CARD_REQUIRED);
  if (savedDefaultChanged(saved, live, record.material.snapshot.defaultPaymentMethodId)) {
    refuseConversion(
      'card_changed',
      `The customer default card changed after a card was saved. ${CARD_CHANGED_NEXT}`,
    );
  } else if (!saved && live !== methodId) {
    refuseConversion(
      'card_required',
      'The default card changed after the preview. It was not switched to an emailed invoice.',
    );
  }
}

function recordedIntentMatches(record: ConversionRecord, live: string | null): boolean {
  const intended = record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId;
  return Boolean(intended) && record.cardSetIntentId === intended && live === intended;
}

function refuseProvenCard(record: ConversionRecord, live: string | null): void {
  if (!record.completedSteps.includes('set_customer_card')) return;
  if (!record.provenCardPaymentMethodId || live !== record.provenCardPaymentMethodId) {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
}

function cardDefaultProven(record: ConversionRecord, live: string | null): boolean {
  const proven = record.provenCardPaymentMethodId;
  if (!proven || !live || live !== proven) return false;
  return record.completedSteps.includes('set_customer_card');
}

function refuseAddedDefault(
  approved: string | null,
  live: string | null,
  saved: string | undefined,
  proven: boolean,
): void {
  if (approved !== null || !live) return;
  if (proven && saved && live === saved) return;
  refuseConversion(
    'card_changed',
    `A default card was added after a preview that had none. ${CARD_CHANGED_NEXT}`,
  );
}

function savedDefaultChanged(
  saved: string | undefined,
  live: string | null,
  approved: string | null,
): boolean {
  return Boolean(saved) && approved !== null && live !== approved;
}

function cardExpired(
  card: { exp_month: number; exp_year: number } | null | undefined,
  now: Date,
): boolean {
  if (!card) return true;
  const expiresAt = Date.UTC(card.exp_year, card.exp_month, 1);
  return now.getTime() >= expiresAt;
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
