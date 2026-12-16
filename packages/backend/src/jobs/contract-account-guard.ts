import type Stripe from 'stripe';
import { SubscriptionStatus, TRIAL_GRACE_DAYS } from '@filone/shared';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import { isStripeContractBillingMode, stripeCustomerIdOf } from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { getStripeClient, isStripeResourceMissing } from '../lib/stripe-client.ts';
import {
  CONTRACT_MARK_PROJECTION,
  getSubscription,
  isConditionalCheckFailure,
  updateSubscription,
} from '../lib/subscription-store.ts';

/**
 * A past-due row that was never converted may be written active again.
 *
 * Stripe says `active`: the customer paid. Leaving the row past_due keeps the
 * access guard read-only, including when a cancel date is also set. A manual
 * row is not this case. A subscription for a different customer, or a sibling
 * of the same customer, is not the subscription this row is billing.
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
  return pastDueRowMatchesSubscription(subscription, stored);
}

/**
 * A tagged subscription became active for a past_due row that names another one.
 *
 * The ids still have to match before the row is written active, so this does
 * not repoint it. The alert names the row, both subscription ids, and the
 * customer, and sales converts it. A different customer is not this case.
 */
export async function alertPastDueReplacementSubscription(
  subscription: Stripe.Subscription,
): Promise<void> {
  if (subscription.status !== 'active') return;
  if (!isStripeContractBillingMode(subscription.metadata)) return;
  const orgId = resolveOrgId(subscription.metadata) ?? (await orgIdFromCustomer(subscription));
  if (!orgId) return;
  const stored = await getSubscription(orgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  if (stored?.subscriptionStatus !== SubscriptionStatus.PastDue) return;
  if (!stored.subscriptionId || stored.subscriptionId === subscription.id) return;
  const customerId = stripeCustomerIdOf(subscription.customer);
  if (stored.stripeCustomerId && customerId && stored.stripeCustomerId !== customerId) return;
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.ReplacementSubscription,
    eventType: 'customer.subscription.updated',
    orgId,
    customerId,
    subscriptionId: subscription.id,
    storedSubscriptionId: stored.subscriptionId,
  });
}

/** The org on the customer, when the subscription metadata does not name one. */
async function orgIdFromCustomer(subscription: Stripe.Subscription): Promise<string | undefined> {
  const customerId = stripeCustomerIdOf(subscription.customer);
  if (!customerId) return undefined;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if ('deleted' in customer && customer.deleted) return undefined;
  return resolveOrgId(customer.metadata);
}

function pastDueRowMatchesSubscription(
  subscription: Stripe.Subscription,
  stored:
    | {
        subscriptionStatus?: string;
        stripeCustomerId?: string;
        subscriptionId?: string;
      }
    | undefined,
): boolean {
  if (stored?.subscriptionStatus !== SubscriptionStatus.PastDue) return false;
  if (!stored.subscriptionId || stored.subscriptionId !== subscription.id) return false;
  return (
    !stored.stripeCustomerId ||
    stored.stripeCustomerId === stripeCustomerIdOf(subscription.customer)
  );
}

/**
 * A held trial update must not leave an earlier `trialEndsAt` on a trialing row.
 *
 * The status stays where it is: writing `trialing` over a contract is what the
 * hold refused. The access guard and the grace enforcer both expire the trial
 * from the date on the row, so an extension Stripe already made has to land
 * or the account locks on the old date. A shorter date is left alone. A row
 * that is not trialing, or that names another subscription, is left alone.
 * A subscription-tagged contract may name the org only on the customer.
 * That org is used before giving up, so the extension is not dropped.
 */
export async function extendHeldContractTrial(
  subscription: Stripe.Subscription,
  orgId: string | undefined,
): Promise<void> {
  if (subscription.status !== 'trialing') return;
  if (typeof subscription.trial_end !== 'number' || subscription.trial_end <= 0) return;
  const resolvedOrgId = orgId ?? (await orgIdFromCustomer(subscription));
  if (!resolvedOrgId) return;
  const stored = await getSubscription(resolvedOrgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  if (stored?.subscriptionStatus !== SubscriptionStatus.Trialing) return;
  if (stored.subscriptionId !== subscription.id) return;
  if (
    stored.stripeCustomerId &&
    stored.stripeCustomerId !== stripeCustomerIdOf(subscription.customer)
  ) {
    return;
  }
  if (!stored.trialEndsAt) return;
  const trialEndsAt = new Date(
    (subscription.trial_end - TRIAL_GRACE_DAYS * 24 * 60 * 60) * 1000,
  ).toISOString();
  if (stored.trialEndsAt >= trialEndsAt) return;
  try {
    await updateSubscription(
      { orgId: resolvedOrgId },
      {
        UpdateExpression: 'SET trialEndsAt = :trialEndsAt, updatedAt = :now',
        ExpressionAttributeValues: {
          ':trialEndsAt': { S: trialEndsAt },
          ':now': { S: new Date().toISOString() },
          ':trialing': { S: SubscriptionStatus.Trialing },
          ':subId': { S: subscription.id },
        },
        // The read above already refuses a date that is not later. This
        // condition is the same rule at write time: a delivery that lands
        // second must not move the date back to the one it read.
        ConditionExpression:
          'subscriptionStatus = :trialing AND subscriptionId = :subId AND (attribute_not_exists(trialEndsAt) OR trialEndsAt < :trialEndsAt)',
      },
    );
  } catch (error) {
    if (!isConditionalCheckFailure(error)) throw error;
  }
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
  // The scan can still name the customer this row had a moment ago. The
  // consistent read is the one the next decision has to trust.
  const customerId = stored?.stripeCustomerId ?? input.stripeCustomerId;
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
