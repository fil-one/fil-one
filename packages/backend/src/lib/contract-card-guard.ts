// The card this conversion will charge, read again before a card conversion writes.
//
// A card saved at Checkout is attached to the customer and is not made the
// customer's invoice default until the old subscription has been closed out.
// Making it the default earlier would let the old trial or self-serve
// subscription charge it. Apply checks that the saved card, or the card the
// preview already showed, is an unexpired card owned by this customer.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { defaultPaymentMethodId } from './contract-conversion-load.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const CARD_REQUIRED = 'A card contract needs a card. It was not switched to an emailed invoice.';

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
  const saved = record.cardPaymentMethodId;
  const live = defaultPaymentMethodId(customer);
  if (recordedIntentMatches(record, live)) return;
  refuseProvenCard(record, live);
  refuseAddedDefault(
    record.material.snapshot.defaultPaymentMethodId,
    live,
    saved,
    cardDefaultProven(record, live),
  );
  if (record.material.card.held && !saved) refuseConversion('card_required', CARD_REQUIRED);
  const methodId = saved ?? record.material.snapshot.defaultPaymentMethodId;
  if (!methodId) refuseConversion('card_required', CARD_REQUIRED);
  if (savedDefaultChanged(saved, live, record.material.snapshot.defaultPaymentMethodId)) {
    refuseConversion(
      'card_changed',
      'The customer default card changed after a card was saved. The preview must be approved again.',
    );
  } else if (!saved && live !== methodId) {
    refuseConversion(
      'card_required',
      'The default card changed after the preview. It was not switched to an emailed invoice.',
    );
  }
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
    refuseConversion('card_changed', 'The customer default card changed before release.');
  }
  const live = defaultPaymentMethodId(customer);
  if (!record.provenCardPaymentMethodId || live !== record.provenCardPaymentMethodId) {
    refuseConversion(
      'card_changed',
      'The customer default card changed before release. The preview must be approved again.',
    );
  }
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
      'The customer default card changed after it was set. The preview must be approved again.',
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
    'A default card was added after a preview that had none. The preview must be approved again.',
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
