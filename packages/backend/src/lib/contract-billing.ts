import { BillingMode, SubscriptionStatus, mapStripeStatus } from '@filone/shared';
import type Stripe from 'stripe';
import { resolveOrgId } from './billing-org-lookup.ts';

/**
 * Metadata key on the Stripe subscription and customer. Not Stripe's
 * subscription setting `billing_mode` (flexible or classic).
 */
export const STRIPE_BILLING_MODE_METADATA_KEY = 'billing_mode';

/**
 * Set only when a conversion sets `cancel_at` from an approved stop date.
 *
 * The value is that `cancel_at` in unix seconds. A cancel without this marker,
 * or with a different instant, is not the approved stop.
 */
export const APPROVED_STOP_METADATA_KEY = 'filone_approved_stop';

export function isApprovedContractStop(subscription: {
  metadata?: { [key: string]: string } | null;
  cancel_at?: number | null;
  ended_at?: number | null;
  status?: string;
}): boolean {
  const marker = subscription.metadata?.[APPROVED_STOP_METADATA_KEY];
  if (!marker) return false;
  const ended = subscription.status === 'canceled' || typeof subscription.ended_at === 'number';
  if (!ended) {
    return typeof subscription.cancel_at === 'number' && marker === String(subscription.cancel_at);
  }
  if (typeof subscription.cancel_at === 'number' && typeof subscription.ended_at === 'number') {
    const gap = subscription.ended_at - subscription.cancel_at;
    return gap >= 0 && gap <= 300 && marker === String(subscription.cancel_at);
  }
  return typeof subscription.ended_at === 'number' && marker === String(subscription.ended_at);
}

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
): ContractPeriod {
  // The one metered item, not whichever item Stripe lists first. A licensed
  // base fee on the same subscription has its own period.
  const item = meteredSubscriptionItem(subscription);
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
 * The subscription item that reports contract usage.
 *
 * The one metered item on the contract's own subscription, whatever its
 * price id. The configured Stripe price is how self-serve checkout is priced;
 * it does not choose this item. More than one metered item is not a choice
 * this code can make, so it returns nothing rather than the first.
 */
export function meteredSubscriptionItem(
  subscription: Stripe.Subscription,
): Stripe.SubscriptionItem | undefined {
  const metered = meteredItems(subscription);
  if (metered.length === 1) return metered[0];
  return undefined;
}

/**
 * More than one metered item on the contract subscription.
 *
 * The configured Stripe price does not pick between them. The caller skips
 * metering instead of reporting against whichever item Stripe listed first.
 */
export function hasAmbiguousMeteredPrice(subscription: Stripe.Subscription): boolean {
  return meteredItems(subscription).length > 1;
}

/** Metered prices in a subscription-item list. Callers page the list themselves. */
export function listMeteredSubscriptionItems(
  items: readonly Stripe.SubscriptionItem[],
): Stripe.SubscriptionItem[] {
  return items.filter(isMeteredSubscriptionItem);
}

function meteredItems(subscription: Stripe.Subscription): Stripe.SubscriptionItem[] {
  return listMeteredSubscriptionItems(subscription.items?.data ?? []);
}

function isMeteredSubscriptionItem(item: Stripe.SubscriptionItem): boolean {
  const recurring = item.price?.recurring;
  if (!recurring) return false;
  if (recurring.usage_type === 'metered') return true;
  return typeof recurring.meter === 'string' && recurring.meter.length > 0;
}

/**
 * The event name of the one metered item's meter.
 *
 * The price carries the meter id. That id is not the event name the usage
 * run sends, so the caller retrieves the meter. No meter, or a meter Stripe
 * no longer has, is missing: the run must not send the global event anyway.
 * Any other lookup error is rethrown so the run retries.
 */
async function readContractMeterEventName(
  subscription: Stripe.Subscription,
  input: {
    retrieveMeter?: (meterId: string) => Promise<{ event_name: string }>;
    isResourceMissing: (error: unknown) => boolean;
  },
): Promise<string | undefined> {
  const meter = meteredSubscriptionItem(subscription)?.price?.recurring?.meter;
  if (typeof meter !== 'string' || meter.length === 0 || !input.retrieveMeter) return undefined;
  try {
    return (await input.retrieveMeter(meter)).event_name;
  } catch (error) {
    if (input.isResourceMissing(error)) return undefined;
    throw error;
  }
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
  /** The metered item has no meter, or Stripe no longer has that meter. */
  MeterMissing: 'meter_missing',
  /**
   * The one metered item bills a different meter than `STRIPE_METER_EVENT_NAME`.
   * Reporting would send the event to the global meter, which this price does
   * not use.
   */
  MeterMismatch: 'meter_mismatch',
  /** More than one metered item. The configured price does not choose. */
  AmbiguousMeteredPrice: 'ambiguous_metered_price',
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
 * the one metered item's period. A different price id is still that item.
 * None, or more than one, is skipped. When the caller names the meter it
 * reports to, that item's meter has to be the same one. The event is not
 * sent to a different meter.
 */
export async function decideContractMeter(input: {
  subscriptionId: string | undefined;
  /** The billing row's Stripe customer. A subscription for anyone else is skipped. */
  stripeCustomerId?: string;
  nowMs: number;
  /**
   * The meter event this run would send (`STRIPE_METER_EVENT_NAME`). When set,
   * a contract item on any other meter is skipped. Absent when the caller is
   * not sending a meter event.
   */
  meterEventName?: string;
  /** Stripe's meter, by id. Used when the price names a meter id and not its event name. */
  retrieveMeter?: (meterId: string) => Promise<{ event_name: string }>;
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
    nowMs: number;
    meterEventName?: string;
    retrieveMeter?: (meterId: string) => Promise<{ event_name: string }>;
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
    nowMs: number;
    meterEventName?: string;
    retrieveMeter?: (meterId: string) => Promise<{ event_name: string }>;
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
  if (hasAmbiguousMeteredPrice(subscription)) {
    return { ok: false, reason: ContractMeterSkipReason.AmbiguousMeteredPrice };
  }
  if (!meteredSubscriptionItem(subscription)) {
    return { ok: false, reason: ContractMeterSkipReason.MeteredPriceMissing };
  }
  if (input.meterEventName) {
    const meterEventName = await readContractMeterEventName(subscription, input);
    if (!meterEventName) {
      return { ok: false, reason: ContractMeterSkipReason.MeterMissing };
    }
    if (meterEventName !== input.meterEventName) {
      return { ok: false, reason: ContractMeterSkipReason.MeterMismatch };
    }
  }
  const period = readContractPeriodStart(subscription, input.nowMs);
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
 * Statuses of a tagged subscription that is still this customer's contract.
 *
 * `active`, `past_due`, `unpaid`, and `trialing` are open. `paused` and
 * `incomplete` are too: the contract has not ended, so a leftover beside one
 * is not the subscription to meter or tear down. `canceled` and
 * `incomplete_expired` are not.
 */
const TAGGED_CONTRACT_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'past_due',
  'unpaid',
  'trialing',
  'paused',
  'incomplete',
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

/**
 * Every subscription page for one customer.
 *
 * Stripe returns at most 100 per call. A tagged contract subscription past
 * that page is still this customer's contract, so the caller does not stop
 * on the first page. An empty page ends the loop even if `has_more` is set.
 */
export async function collectSubscriptionPages(
  listPage: (startingAfter?: string) => Promise<{ data: Stripe.Subscription[]; has_more: boolean }>,
): Promise<Stripe.Subscription[]> {
  const subscriptions: Stripe.Subscription[] = [];
  let startingAfter: string | undefined;
  do {
    const page = await listPage(startingAfter);
    subscriptions.push(...page.data);
    const lastId = page.data.at(-1)?.id;
    startingAfter = page.has_more && lastId ? lastId : undefined;
  } while (startingAfter);
  return subscriptions;
}

export function stripeCustomerIdOf(
  customer: Stripe.Subscription['customer'] | Stripe.Invoice['customer'] | null | undefined,
): string | undefined {
  if (!customer) return undefined;
  return typeof customer === 'string' ? customer : customer.id;
}

/**
 * A trialing update has to read the customer before it writes.
 *
 * An active update does not. A past-due row that was never converted has to
 * be able to become active when the invoice is paid, and that write is what
 * gives the account access again. A trialing write on a row that is still
 * self-serve can put a contract customer onto a trial that later locks them.
 * `past_due`, `unpaid`, and a scheduled cancel already have to read the
 * customer, because those writes take access away.
 */
export function subscriptionUpdateMustReadContractCustomer(subscription: {
  status: string;
  cancel_at_period_end?: boolean | null;
  cancel_at?: number | null;
}): boolean {
  if (subscription.status === 'trialing') return true;
  return subscriptionUpdateWouldReduceAccess(subscription);
}

/**
 * A failed card on a self-serve subscription.
 *
 * Decided from the invoice payload alone. A contract tag on the invoice or
 * its subscription snapshot, and an invoice Stripe emails (`send_invoice`),
 * are not that metric. The caller emits only after the lookups say it is not
 * a contract. A failed lookup is not counted: the customer or the billing
 * row may still show a contract this payload does not carry.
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
    /**
     * The billing row for this customer when the invoice names no org.
     * A contract row found this way is not a self-serve card failure.
     */
    findBillingRowByCustomer?: (customerId: string) => Promise<
      | {
          orgId?: string;
          subscriptionStatus?: string;
          billingMode?: string;
        }
      | undefined
    >;
    /** A missing Stripe subscription is not a reason to count the invoice as a card. */
    isResourceMissing?: (error: unknown) => boolean;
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
  const subscriptionMetadata = await subscriptionMetadataForCustomer(
    subscriptionId,
    customerId,
    deps,
  );
  const orgId =
    resolveOrgId(customerMetadata, subscriptionMetadata, invoice.metadata) ?? inlineOrgId;
  if (
    isStripeContractBillingMode(customerMetadata) ||
    isStripeContractBillingMode(subscriptionMetadata)
  ) {
    return { contract: true, customerId, subscriptionId, orgId };
  }
  if (!orgId) {
    const row = await deps.findBillingRowByCustomer?.(customerId);
    return {
      contract: isContractBillingRow(row),
      customerId,
      subscriptionId,
      orgId: row?.orgId,
    };
  }

  const row = await deps.readBillingRow(orgId);
  return { contract: isContractBillingRow(row), customerId, subscriptionId, orgId };
}

/**
 * Metadata of the subscription this invoice is paying, when that subscription
 * belongs to this customer.
 *
 * A subscription id that belongs to someone else is ignored. Its contract tag
 * must not decide this invoice, and a missing subscription is not a card
 * failure by itself: the customer and the billing row still answer.
 */
async function subscriptionMetadataForCustomer(
  subscriptionId: string | undefined,
  customerId: string,
  deps: {
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    isResourceMissing?: (error: unknown) => boolean;
  },
): Promise<Stripe.Metadata | null | undefined> {
  if (!subscriptionId) return undefined;
  try {
    const subscription = await deps.retrieveSubscription(subscriptionId);
    if (stripeCustomerIdOf(subscription.customer) !== customerId) return undefined;
    return subscription.metadata;
  } catch (error) {
    if (deps.isResourceMissing?.(error)) return undefined;
    throw error;
  }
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
