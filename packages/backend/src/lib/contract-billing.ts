import { BillingMode, SubscriptionStatus, mapStripeStatus } from '@filone/shared';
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

/**
 * A manual row may be a contract whose tag is only on the customer.
 *
 * A self-serve row is not this. An update that would reduce access still
 * reads that row's customer before it writes.
 */
export function billingRowCouldBeContract(
  record: { subscriptionStatus?: string } | undefined,
): boolean {
  return record?.subscriptionStatus === SubscriptionStatus.Manual;
}

/**
 * A Stripe status the access guard would turn into read-only or no access.
 *
 * `past_due`, `unpaid`, and `paused` become read-only. `incomplete_expired`
 * becomes canceled. A literal `canceled` does not: the deletion event owns it.
 */
export function subscriptionStatusWouldReduceAccess(status: string): boolean {
  if (status === 'canceled') return false;
  const mapped = mapStripeStatus(status);
  return mapped === SubscriptionStatus.PastDue || mapped === SubscriptionStatus.Canceled;
}

/**
 * An untagged subscription update that must not be written onto a contract.
 *
 * A cancel date reduces access even while the status is still `active` or
 * `trialing`. Those two statuses with no cancel date do not, so the update
 * can be written without reading the customer.
 */
export function subscriptionUpdateWouldReduceAccess(subscription: {
  status: string;
  cancel_at_period_end?: boolean | null;
  cancel_at?: number | null;
}): boolean {
  if (subscription.cancel_at_period_end === true) return true;
  if (typeof subscription.cancel_at === 'number' && subscription.cancel_at > 0) return true;
  return subscriptionStatusWouldReduceAccess(subscription.status);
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
 * A configured price id matches only that price. Another metered item is not
 * a stand-in when the configured price is absent. With no price id, the item
 * whose price names a meter wins, then any metered price.
 */
export function meteredSubscriptionItem(
  subscription: Stripe.Subscription,
  priceId?: string,
): Stripe.SubscriptionItem | undefined {
  const metered = (subscription.items?.data ?? []).filter(isMeteredSubscriptionItem);
  if (priceId) return metered.find((item) => item.price?.id === priceId);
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
  TaggedSibling: 'tagged_contract_sibling',
  WrongCustomer: 'wrong_customer',
  MeteredPriceMissing: 'metered_price_missing',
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
 * and is itself tagged `billing_mode=contract` or is the customer's contract
 * subscription. A customer tag meters `active`, `past_due`, and `unpaid`. It
 * does not meter a trialing leftover, or an untagged sibling when another
 * subscription carries the contract tag. The current time has to sit inside
 * the configured metered price's period.
 */
export async function decideContractMeter(input: {
  subscriptionId: string | undefined;
  /** The billing row's Stripe customer. A subscription for anyone else is skipped. */
  stripeCustomerId?: string;
  /** The usage price. When it is set and missing from the subscription, metering is skipped. */
  priceId?: string;
  nowMs: number;
  retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
  retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  /**
   * The customer's other subscriptions. Used to skip an untagged sibling when
   * a tagged contract subscription is also open. Absent in tests that do not
   * exercise that choice.
   */
  listCustomerSubscriptions?: (customerId: string) => Promise<Stripe.Subscription[]>;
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
    listCustomerSubscriptions?: (customerId: string) => Promise<Stripe.Subscription[]>;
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
    listCustomerSubscriptions?: (customerId: string) => Promise<Stripe.Subscription[]>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<ContractMeterDecision> {
  const contract = await subscriptionIsContractToMeter(subscription, input);
  if (contract === 'untagged') return { ok: false, reason: ContractMeterSkipReason.Untagged };
  if (contract === 'tagged_sibling') {
    return { ok: false, reason: ContractMeterSkipReason.TaggedSibling };
  }
  if (input.priceId && !meteredSubscriptionItem(subscription, input.priceId)) {
    return { ok: false, reason: ContractMeterSkipReason.MeteredPriceMissing };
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

/** Statuses a customer-level contract tag can meter. A trialing leftover is not one of them. */
const CUSTOMER_TAG_METER_STATUSES: ReadonlySet<string> = new Set(['active', 'past_due', 'unpaid']);

/**
 * Statuses that still belong to a contract when the subscription itself is tagged.
 * A trialing subscription counts only together with that tag.
 */
const TAGGED_CONTRACT_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'past_due',
  'unpaid',
  'trialing',
]);

type ContractMeterMatch = 'meter' | 'untagged' | 'tagged_sibling';

/**
 * A subscription is metered when it carries the contract tag, or when the
 * customer tag identifies it and no other subscription carries the tag.
 * `past_due` and `unpaid` count. A trialing leftover does not.
 */
async function subscriptionIsContractToMeter(
  subscription: Stripe.Subscription,
  input: {
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    listCustomerSubscriptions?: (customerId: string) => Promise<Stripe.Subscription[]>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<ContractMeterMatch> {
  if (isStripeContractBillingMode(subscription.metadata)) return 'meter';
  if (!CUSTOMER_TAG_METER_STATUSES.has(subscription.status)) return 'untagged';
  const customerId = stripeCustomerIdOf(subscription.customer);
  if (!customerId) return 'untagged';
  if (!(await customerCarriesContractTag(customerId, input))) return 'untagged';
  if (await taggedContractSiblingExists(customerId, subscription.id, input)) {
    return 'tagged_sibling';
  }
  return 'meter';
}

async function customerCarriesContractTag(
  customerId: string,
  input: {
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<boolean> {
  try {
    const customer = await input.retrieveCustomer(customerId);
    if ('deleted' in customer && customer.deleted) return false;
    return isStripeContractBillingMode(customer.metadata);
  } catch (error) {
    if (input.isResourceMissing(error)) return false;
    throw error;
  }
}

async function taggedContractSiblingExists(
  customerId: string,
  subscriptionId: string,
  input: {
    listCustomerSubscriptions?: (customerId: string) => Promise<Stripe.Subscription[]>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<boolean> {
  if (!input.listCustomerSubscriptions) return false;
  let subscriptions: Stripe.Subscription[];
  try {
    subscriptions = await input.listCustomerSubscriptions(customerId);
  } catch (error) {
    if (input.isResourceMissing(error)) return false;
    throw error;
  }
  return subscriptions.some((sibling) => isTaggedContractSibling(sibling, subscriptionId));
}

export function isTaggedContractSibling(
  subscription: Stripe.Subscription,
  exceptId: string,
): boolean {
  if (subscription.id === exceptId) return false;
  if (!TAGGED_CONTRACT_STATUSES.has(subscription.status)) return false;
  return isStripeContractBillingMode(subscription.metadata);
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
 * are not that metric. The caller emits after a successful lookup when the
 * invoice is not a contract, and also when that lookup fails, so a failure
 * that never recovers is still counted once.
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
