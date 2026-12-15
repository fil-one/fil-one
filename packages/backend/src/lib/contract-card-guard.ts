// The live card, read again before a card conversion writes anything.
//
// A card saved for the hold is not enough on its own. Apply uses the payment
// method on the customer right now, and only when it is the one this
// conversion's Checkout session saved, or the one the preview already showed.
// The card-conversion switch stays off until that first invoice can be held
// as a draft. Neither check switches the contract to an emailed invoice.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { defaultPaymentMethodId } from './contract-conversion-load.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const CARD_REQUIRED =
  'A card contract needs a default card. It was not switched to an emailed invoice.';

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
  const customer = await deps.stripe.customers.retrieve(
    record.material.snapshot.storedStripeCustomerId,
  );
  const live = liveDefaultCard(customer);
  const saved = record.cardPaymentMethodId;
  if (record.material.card.held && !saved) refuseConversion('card_required', CARD_REQUIRED);
  const expected = saved ?? record.material.snapshot.defaultPaymentMethodId;
  if (!live || live !== expected) {
    refuseConversion(
      'card_required',
      saved
        ? 'The default card is not the card this conversion saved. It was not switched to an emailed invoice.'
        : CARD_REQUIRED,
    );
  }
}

function liveDefaultCard(customer: Stripe.Customer | Stripe.DeletedCustomer): string | null {
  if ('deleted' in customer && customer.deleted) return null;
  return defaultPaymentMethodId(customer);
}
