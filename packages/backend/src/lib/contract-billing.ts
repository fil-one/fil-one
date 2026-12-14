import { BillingMode, SubscriptionStatus } from '@filone/shared';
import type Stripe from 'stripe';
import { resolveOrgId } from './billing-org-lookup.ts';

/**
 * Metadata key on the Stripe subscription and customer. Not Stripe's
 * subscription setting `billing_mode` (flexible or classic).
 */
export const STRIPE_BILLING_MODE_METADATA_KEY = 'billing_mode';

/**
 * A manual billing row marked as a contract.
 *
 * The status stays `manual`. That is what the access guard, the grace
 * enforcer and the webhook status condition already treat as never locked
 * and never canceled. `billingMode` only selects this row for usage reporting
 * and for the contract card-setup flag.
 */
export function isContractBillingRow(
  record: { subscriptionStatus?: string; billingMode?: string } | undefined,
): boolean {
  return (
    record?.subscriptionStatus === SubscriptionStatus.Manual &&
    record.billingMode === BillingMode.Contract
  );
}

export function isStripeContractBillingMode(metadata: Stripe.Metadata | null | undefined): boolean {
  return metadata?.[STRIPE_BILLING_MODE_METADATA_KEY] === BillingMode.Contract;
}

/** An open Stripe billing period the usage report can average over. */
export interface OpenContractPeriod {
  periodStart: string;
}

/**
 * The subscription has no period that contains the current time.
 *
 * That is a start still in the future, a missing bound, or an end that has
 * already passed. TODO(sc-1808): a contract that starts in the future, before
 * its first period, is this case. The PRD leaves the schedule and billing
 * anchor open. Callers skip the report. They do not fall back to dates stored
 * on the billing row, which go stale because webhook writes skip a manual row.
 */
export interface ContractPeriodNotStarted {
  notStarted: true;
}

export type ContractPeriod = OpenContractPeriod | ContractPeriodNotStarted;

export function readContractPeriodStart(
  subscription: Stripe.Subscription,
  nowMs: number,
  priceId?: string,
): ContractPeriod {
  // The metered price, not whichever item Stripe lists first. A licensed
  // base fee on the same subscription has its own period.
  const item = meteredSubscriptionItem(subscription, priceId);
  const start = item?.current_period_start;
  const end = item?.current_period_end;
  // The end is exclusive: a period that ends at this instant is already closed.
  if (
    start === undefined ||
    end === undefined ||
    start <= 0 ||
    end <= 0 ||
    start * 1000 > nowMs ||
    end * 1000 <= nowMs
  ) {
    return { notStarted: true };
  }
  return { periodStart: new Date(start * 1000).toISOString() };
}

/**
 * The subscription item that reports usage.
 *
 * A price id picks that price when the subscription has more than one metered
 * item. Otherwise the item whose price names a meter, then any metered price.
 */
export function meteredSubscriptionItem(
  subscription: Stripe.Subscription,
  priceId?: string,
): Stripe.SubscriptionItem | undefined {
  const metered = (subscription.items?.data ?? []).filter(isMeteredSubscriptionItem);
  if (priceId) {
    const matched = metered.find((item) => item.price?.id === priceId);
    if (matched) return matched;
  }
  return metered.find((item) => item.price?.recurring?.meter) ?? metered[0];
}

function isMeteredSubscriptionItem(item: Stripe.SubscriptionItem): boolean {
  const recurring = item.price?.recurring;
  if (!recurring) return false;
  if (recurring.usage_type === 'metered') return true;
  return typeof recurring.meter === 'string' && recurring.meter.length > 0;
}

/** Why the usage run must not meter this contract row. */
export const ContractMeterSkipReason = {
  MissingSubscription: 'missing_subscription',
  SubscriptionMissing: 'subscription_missing',
  SubscriptionEnded: 'subscription_ended',
  NotMeterable: 'not_meterable',
  Untagged: 'not_tagged_contract',
  WrongCustomer: 'wrong_customer',
  NoOpenPeriod: 'no_open_period',
} as const;
export type ContractMeterSkipReason =
  (typeof ContractMeterSkipReason)[keyof typeof ContractMeterSkipReason];

export type ContractMeterDecision =
  | { ok: true; periodStart: string }
  | { ok: false; reason: ContractMeterSkipReason };

/**
 * Whether a manual contract row may be metered from this Stripe subscription.
 *
 * The id stored on the row is not enough: it may still be the trial the org
 * signed up with, or a contract Stripe has already ended. Meter only a
 * subscription that belongs to this customer, is not paused or incomplete,
 * and is itself tagged `billing_mode=contract` or is the customer's active
 * contract subscription. A customer tag alone does not meter a leftover trial.
 * The current time has to sit inside the metered item's period.
 */
export async function decideContractMeter(input: {
  subscriptionId: string | undefined;
  /** The billing row's Stripe customer. A subscription for anyone else is skipped. */
  stripeCustomerId?: string;
  /** The usage price, when the worker has one, so a second metered item is not used. */
  priceId?: string;
  nowMs: number;
  retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
  retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  isResourceMissing: (error: unknown) => boolean;
}): Promise<ContractMeterDecision> {
  if (!input.subscriptionId) {
    return { ok: false, reason: ContractMeterSkipReason.MissingSubscription };
  }
  const retrieved = await retrieveOpenSubscription(input.subscriptionId, input);
  if (!retrieved.ok) return retrieved;
  return meterRetrievedSubscription(retrieved.subscription, input);
}

function meterRetrievedSubscription(
  subscription: Stripe.Subscription,
  input: {
    stripeCustomerId?: string;
    priceId?: string;
    nowMs: number;
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<ContractMeterDecision> {
  if (subscriptionBelongsToSomeoneElse(subscription, input.stripeCustomerId)) {
    return Promise.resolve({ ok: false, reason: ContractMeterSkipReason.WrongCustomer });
  }
  if (isClosedStripeSubscription(subscription)) {
    return Promise.resolve({ ok: false, reason: ContractMeterSkipReason.SubscriptionEnded });
  }
  if (isPausedOrIncomplete(subscription)) {
    return Promise.resolve({ ok: false, reason: ContractMeterSkipReason.NotMeterable });
  }
  return meterOpenSubscription(subscription, input);
}

async function meterOpenSubscription(
  subscription: Stripe.Subscription,
  input: {
    priceId?: string;
    nowMs: number;
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<ContractMeterDecision> {
  if (!(await subscriptionIsContractToMeter(subscription, input))) {
    return { ok: false, reason: ContractMeterSkipReason.Untagged };
  }
  const period = readContractPeriodStart(subscription, input.nowMs, input.priceId);
  if ('notStarted' in period) return { ok: false, reason: ContractMeterSkipReason.NoOpenPeriod };
  return { ok: true, periodStart: period.periodStart };
}

function subscriptionBelongsToSomeoneElse(
  subscription: Stripe.Subscription,
  stripeCustomerId: string | undefined,
): boolean {
  if (!stripeCustomerId) return false;
  return stripeCustomerIdOf(subscription.customer) !== stripeCustomerId;
}

async function retrieveOpenSubscription(
  subscriptionId: string,
  input: {
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<
  { ok: true; subscription: Stripe.Subscription } | { ok: false; reason: ContractMeterSkipReason }
> {
  try {
    return { ok: true, subscription: await input.retrieveSubscription(subscriptionId) };
  } catch (error) {
    if (input.isResourceMissing(error)) {
      return { ok: false, reason: ContractMeterSkipReason.SubscriptionMissing };
    }
    throw error;
  }
}

function isClosedStripeSubscription(subscription: Stripe.Subscription): boolean {
  if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') {
    return true;
  }
  return typeof subscription.ended_at === 'number' && subscription.ended_at > 0;
}

function isPausedOrIncomplete(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'paused' || subscription.status === 'incomplete';
}

/**
 * A subscription is metered when it carries the contract tag, or when it is
 * the customer's active contract subscription. A trialing leftover is neither,
 * even if the customer is tagged.
 */
async function subscriptionIsContractToMeter(
  subscription: Stripe.Subscription,
  input: {
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<boolean> {
  if (isStripeContractBillingMode(subscription.metadata)) return true;
  if (subscription.status !== 'active') return false;
  const customerId = stripeCustomerIdOf(subscription.customer);
  if (!customerId) return false;
  try {
    const customer = await input.retrieveCustomer(customerId);
    if ('deleted' in customer && customer.deleted) return false;
    return isStripeContractBillingMode(customer.metadata);
  } catch (error) {
    if (input.isResourceMissing(error)) return false;
    throw error;
  }
}

function stripeCustomerIdOf(
  customer: Stripe.Subscription['customer'] | null | undefined,
): string | undefined {
  if (!customer) return undefined;
  return typeof customer === 'string' ? customer : customer.id;
}

/**
 * A failed card on a self-serve subscription.
 *
 * Decided from the invoice payload alone. A contract tag on the invoice or
 * its subscription snapshot, and an invoice Stripe emails (`send_invoice`),
 * are not that metric. The caller emits after the lookups succeed, so a
 * retry of a failed lookup does not count the same invoice twice.
 */
export function isSelfServeCardFailure(invoice: Stripe.Invoice): boolean {
  if (invoice.collection_method === 'send_invoice') return false;
  return !invoiceCarriesContractBillingMode(invoice);
}

export interface ContractInvoiceClassification {
  contract: boolean;
  orgId?: string;
  customerId?: string;
  subscriptionId?: string;
}

/**
 * Whether an invoice is for a contract.
 *
 * The event's own metadata is enough when Stripe copied `billing_mode` onto
 * the invoice or its subscription snapshot. Otherwise the customer, then the
 * subscription, then the billing row are checked. A manual row marked
 * `contract` counts even when the Stripe objects were not tagged.
 */
export async function classifyContractInvoice(
  invoice: Stripe.Invoice,
  deps: {
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    readBillingRow: (
      orgId: string,
    ) => Promise<{ subscriptionStatus?: string; billingMode?: string } | undefined>;
  },
): Promise<ContractInvoiceClassification> {
  const customerId = invoiceCustomerId(invoice);
  const subscriptionId = invoiceSubscriptionId(invoice);
  const inlineOrgId = resolveOrgId(
    invoice.metadata,
    invoice.parent?.subscription_details?.metadata,
    expandedCustomerMetadata(invoice.customer),
  );

  if (invoiceCarriesContractBillingMode(invoice)) {
    return { contract: true, customerId, subscriptionId, orgId: inlineOrgId };
  }
  if (!customerId) return { contract: false, subscriptionId };

  const customer = await deps.retrieveCustomer(customerId);
  const customerMetadata = customerMetadataOf(customer);
  let subscriptionMetadata: Stripe.Metadata | null | undefined;
  if (subscriptionId) {
    const subscription = await deps.retrieveSubscription(subscriptionId);
    subscriptionMetadata = subscription.metadata;
  }
  const orgId =
    resolveOrgId(customerMetadata, subscriptionMetadata, invoice.metadata) ?? inlineOrgId;
  if (
    isStripeContractBillingMode(customerMetadata) ||
    isStripeContractBillingMode(subscriptionMetadata)
  ) {
    return { contract: true, customerId, subscriptionId, orgId };
  }
  if (!orgId) return { contract: false, customerId, subscriptionId };

  const row = await deps.readBillingRow(orgId);
  return { contract: isContractBillingRow(row), customerId, subscriptionId, orgId };
}

function invoiceCarriesContractBillingMode(invoice: Stripe.Invoice): boolean {
  if (isStripeContractBillingMode(invoice.metadata)) return true;
  const details = invoice.parent?.subscription_details;
  if (details && isStripeContractBillingMode(details.metadata)) return true;
  if (isStripeContractBillingMode(metadataOfSubscription(details?.subscription))) return true;
  if (isStripeContractBillingMode(expandedCustomerMetadata(invoice.customer))) return true;
  // Webhook endpoints on an API version from before `parent` put the
  // subscription on the invoice itself.
  const legacy = invoice as Stripe.Invoice & {
    subscription?: string | Stripe.Subscription | null;
  };
  return isStripeContractBillingMode(metadataOfSubscription(legacy.subscription));
}

function invoiceCustomerId(invoice: Stripe.Invoice): string | undefined {
  const customer = invoice.customer;
  if (!customer) return undefined;
  return typeof customer === 'string' ? customer : customer.id;
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const fromParent = idOfSubscription(invoice.parent?.subscription_details?.subscription);
  if (fromParent) return fromParent;
  const legacy = invoice as Stripe.Invoice & {
    subscription?: string | Stripe.Subscription | null;
  };
  return idOfSubscription(legacy.subscription);
}

function idOfSubscription(
  subscription: string | Stripe.Subscription | null | undefined,
): string | undefined {
  if (!subscription) return undefined;
  return typeof subscription === 'string' ? subscription : subscription.id;
}

function metadataOfSubscription(
  subscription: string | Stripe.Subscription | null | undefined,
): Stripe.Metadata | null | undefined {
  if (!subscription || typeof subscription === 'string') return undefined;
  return subscription.metadata;
}

function expandedCustomerMetadata(
  customer: Stripe.Invoice['customer'],
): Stripe.Metadata | null | undefined {
  if (!customer || typeof customer === 'string') return undefined;
  return customerMetadataOf(customer);
}

function customerMetadataOf(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): Stripe.Metadata | null | undefined {
  if ('deleted' in customer && customer.deleted) return undefined;
  return customer.metadata;
}
