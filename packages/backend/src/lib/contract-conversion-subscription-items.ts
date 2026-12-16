// The adoption check and the created-subscription check read the same item list.
//
// Tiers are on the price only when the list asks for them. A page that does
// not say whether more items exist, an empty page that claims more exist, or
// a cursor that repeats is not a complete list.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { collectStripePages } from './contract-conversion-pages.ts';

export function listExpandedSubscriptionItems(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.SubscriptionItem[]> {
  return collectStripePages((startingAfter) =>
    deps.stripe.subscriptionItems.list({
      subscription: subscriptionId,
      limit: 100,
      expand: ['data.price.tiers'],
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
}
