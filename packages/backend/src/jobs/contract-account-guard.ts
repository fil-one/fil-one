import type Stripe from 'stripe';
import { SubscriptionStatus } from '@filone/shared';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import { isStripeContractBillingMode, stripeCustomerIdOf } from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { getStripeClient, isStripeResourceMissing } from '../lib/stripe-client.ts';
import { CONTRACT_MARK_PROJECTION, getSubscription } from '../lib/subscription-store.ts';

/**
 * A tagged contract subscription may still write when the row was never converted.
 *
 * The row is `past_due` and Stripe now says `active`: the customer paid. Leaving
 * the row past_due keeps the access guard read-only. A manual row is not this
 * case, and neither is a subscription for a different customer.
 */
export async function unconvertedPastDueCanRecover(
  subscription: Stripe.Subscription,
): Promise<boolean> {
  if (subscription.status !== 'active') return false;
  let orgId = resolveOrgId(subscription.metadata);
  if (!orgId) {
    const customerId = stripeCustomerIdOf(subscription.customer);
    if (!customerId) return false;
    const customer = await getStripeClient().customers.retrieve(customerId);
    if ('deleted' in customer && customer.deleted) return false;
    orgId = resolveOrgId(customer.metadata);
  }
  if (!orgId) return false;
  const stored = await getSubscription(orgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  if (
    stored?.stripeCustomerId &&
    stripeCustomerIdOf(subscription.customer) !== stored.stripeCustomerId
  ) {
    return false;
  }
  return stored?.subscriptionStatus === SubscriptionStatus.PastDue;
}

/**
 * The grace enforcer found no subscription it can act on.
 *
 * A manual row stays, including when the subscription id on it is gone from
 * Stripe. A customer tagged `billing_mode=contract` stays too, so an
 * unconverted contract is not locked because the subscription could not be
 * read. A missing customer is not that tag. Any other Stripe error is
 * rethrown so this run does not lock the account on a failed lookup.
 */
export async function keepAccountWhenSubscriptionMissing(input: {
  orgId: string;
  stripeCustomerId?: string;
}): Promise<boolean> {
  const stored = await getSubscription(input.orgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  if (stored?.subscriptionStatus === SubscriptionStatus.Manual) {
    console.info('[grace-period-enforcer] Not canceling a manual account', {
      orgId: input.orgId,
    });
    return true;
  }
  const customerId = input.stripeCustomerId ?? stored?.stripeCustomerId;
  if (!customerId) return false;
  try {
    const customer = await getStripeClient().customers.retrieve(customerId);
    if (
      ('deleted' in customer && customer.deleted) ||
      !isStripeContractBillingMode(customer.metadata)
    ) {
      return false;
    }
  } catch (error) {
    if (isStripeResourceMissing(error)) return false;
    throw error;
  }
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.CancelSkipped,
    eventType: 'grace-period-enforcer',
    orgId: input.orgId,
    customerId,
  });
  return true;
}
