// Whether a Stripe subscription may be stored as an org's contract, and the
// one billing-row write that records it.
//
// The check reads the billing row, the org profile's deletion fence, and
// Stripe, and writes nothing. A missing Stripe customer on the row is a
// refusal, not a match. Invoices on the subscription are listed so a preview
// can show the balance. This module has no call that voids, deletes, or
// marks an invoice uncollectible. The only write is
// `commitContractBillingRow` in `contract-conversion-commit.ts`: it re-checks,
// then sends one transaction. The profile must not be deleting, and the
// billing row must still match the check the caller accepted. That
// transaction sets `billingMode` and `subscriptionId` together and does not
// call Stripe. A caller that tags `billing_mode=contract` does that only
// after the write succeeds. Tagging first would leave Stripe calling the
// account a contract while the row still names another subscription.

import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type Stripe from 'stripe';

import { listMeteredSubscriptionItems, stripeCustomerIdOf } from './contract-billing.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';

/**
 * Why a subscription cannot be stored as this org's contract.
 *
 * Each value is stable for callers that branch on it. A missing Stripe
 * customer is its own reason: the usage worker treats a missing id as a
 * match, and this check does not.
 */
export const ContractSubscriptionRefusal = {
  MissingBillingRow: 'missing_billing_row',
  OrgDeleting: 'org_deleting',
  MissingStripeCustomer: 'missing_stripe_customer',
  SuppliedCustomerBlank: 'supplied_customer_blank',
  SuppliedCustomerDiffers: 'supplied_customer_differs',
  InvalidSubscriptionId: 'invalid_subscription_id',
  SubscriptionMissing: 'subscription_missing',
  WrongCustomer: 'wrong_customer',
  CustomerDeleted: 'customer_deleted',
  CustomerMissing: 'customer_missing',
  SubscriptionEnded: 'subscription_ended',
  SubscriptionNotConvertible: 'subscription_not_convertible',
  MeteredItemMissing: 'metered_item_missing',
  AmbiguousMeteredItem: 'ambiguous_metered_item',
  MeterMissing: 'meter_missing',
  MeterDeactivated: 'meter_deactivated',
  MeterMismatch: 'meter_mismatch',
  StripePageIncomplete: 'stripe_page_incomplete',
} as const;
export type ContractSubscriptionRefusal =
  (typeof ContractSubscriptionRefusal)[keyof typeof ContractSubscriptionRefusal];

/**
 * The write did not land.
 *
 * `concurrent_change` is the billing-row condition. `subscription_changed` is
 * the re-check disagreeing with the check the caller already showed.
 */
export const ContractRowWriteRefusal = {
  ConcurrentChange: 'concurrent_change',
  SubscriptionChanged: 'subscription_changed',
  /** DynamoDB aborted the transaction. The row was not changed. */
  TransactionConflict: 'transaction_conflict',
  /**
   * DynamoDB cancelled the transaction for a reason this check does not map.
   * The transaction is atomic, so the row was not written.
   */
  TransactionCanceled: 'transaction_canceled',
} as const;
export type ContractRowWriteRefusal =
  (typeof ContractRowWriteRefusal)[keyof typeof ContractRowWriteRefusal];

const REFUSAL_MESSAGES: Record<ContractSubscriptionRefusal, string> = {
  [ContractSubscriptionRefusal.MissingBillingRow]: 'The org has no billing row.',
  [ContractSubscriptionRefusal.OrgDeleting]: 'The org is deleted or being deleted.',
  [ContractSubscriptionRefusal.MissingStripeCustomer]:
    'The billing row has no Stripe customer. A missing customer is not a match.',
  [ContractSubscriptionRefusal.SuppliedCustomerBlank]:
    'The Stripe customer id is blank. Leave it out, or pass the customer id on the billing row.',
  [ContractSubscriptionRefusal.SuppliedCustomerDiffers]:
    'The Stripe customer does not match the billing row.',
  [ContractSubscriptionRefusal.InvalidSubscriptionId]:
    'Pass the contract subscription id (sub_ followed by letters and digits).',
  [ContractSubscriptionRefusal.SubscriptionMissing]: 'Stripe has no subscription with that id.',
  [ContractSubscriptionRefusal.WrongCustomer]:
    'The subscription belongs to a different Stripe customer.',
  [ContractSubscriptionRefusal.CustomerDeleted]: 'The Stripe customer is deleted.',
  [ContractSubscriptionRefusal.CustomerMissing]:
    "Stripe has no customer with the billing row's id.",
  [ContractSubscriptionRefusal.SubscriptionEnded]: 'The subscription has ended.',
  [ContractSubscriptionRefusal.SubscriptionNotConvertible]:
    'Only a trialing, active, past_due, or unpaid subscription can be converted.',
  [ContractSubscriptionRefusal.MeteredItemMissing]: 'The subscription has no metered item.',
  [ContractSubscriptionRefusal.AmbiguousMeteredItem]:
    'The subscription has more than one metered item.',
  [ContractSubscriptionRefusal.MeterMissing]:
    'The metered item has no meter the usage worker reports to.',
  [ContractSubscriptionRefusal.MeterDeactivated]:
    'The meter on this subscription is not active, so usage cannot be reported to it.',
  [ContractSubscriptionRefusal.MeterMismatch]: 'The metered item is not on the configured meter.',
  [ContractSubscriptionRefusal.StripePageIncomplete]:
    'Stripe returned a page that cannot be continued, so the check stopped instead of treating it as the full list.',
};

export function contractCommitRefusalMessage(
  reason: ContractSubscriptionRefusal | ContractRowWriteRefusal,
): string {
  if (reason === ContractRowWriteRefusal.ConcurrentChange) {
    return 'The billing row changed during the write.';
  }
  if (reason === ContractRowWriteRefusal.SubscriptionChanged) {
    return 'The subscription or the billing row changed between the check and the write.';
  }
  if (reason === ContractRowWriteRefusal.TransactionConflict) {
    return 'The write conflicted with another change. Run the dry run again.';
  }
  if (reason === ContractRowWriteRefusal.TransactionCanceled) {
    return 'The transaction was cancelled. The billing row was not written.';
  }
  return contractSubscriptionRefusalMessage(reason);
}

export function contractSubscriptionRefusalMessage(reason: ContractSubscriptionRefusal): string {
  return REFUSAL_MESSAGES[reason];
}

/**
 * An invoice on the subscription being converted. Listed, never changed.
 *
 * `amount` is `amount_remaining` in minor units. The operator script prints
 * major units. `draft` is included only when the subscription is `unpaid`.
 */
export interface ContractOpenInvoice {
  id: string;
  /** Unpaid balance in `currency`'s minor unit (`amount_remaining`). */
  amount: number;
  currency: string;
  /** ISO-8601 due date. Absent when the invoice has none. */
  dueDate?: string;
  status: 'open' | 'draft';
}

/** One page of Stripe invoices. Only the fields the preview keeps. */
interface ListedInvoice {
  id: string;
  amount_remaining: number;
  currency: string;
  due_date: number | null;
  status: string | null;
}

/**
 * The Stripe reads the check needs.
 *
 * Retrieve and list only. There is no method that updates a subscription, a
 * customer, or a meter, and none that voids, deletes, or marks an invoice
 * uncollectible. Do not add one: open invoices are shown and left open.
 */
export interface ContractStripeReader {
  subscriptions: {
    retrieve: (id: string, params?: { expand?: string[] }) => Promise<Stripe.Subscription>;
  };
  customers: {
    retrieve: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  };
  billing: {
    meters: {
      retrieve: (id: string) => Promise<{ event_name: string; status?: string | null }>;
    };
  };
  subscriptionItems: {
    list: (params: {
      subscription: string;
      limit?: number;
      starting_after?: string;
      expand?: string[];
    }) => Promise<{ data: Stripe.SubscriptionItem[]; has_more: boolean }>;
  };
  invoices: {
    list: (params: {
      subscription: string;
      status: 'open' | 'draft' | 'paid';
      limit?: number;
      starting_after?: string;
    }) => Promise<{ data: ListedInvoice[]; has_more: boolean }>;
  };
}

export interface ContractSubscriptionDeps {
  dynamo: DynamoDBClient;
  billingTableName: string;
  /** UserInfoTable, where the org profile keeps the `deleting` fence. */
  userInfoTableName: string;
  stripe: ContractStripeReader;
  isResourceMissing: (error: unknown) => boolean;
}

export interface VerifyContractSubscriptionInput {
  orgId: string;
  subscriptionId: string;
  /**
   * When the caller already has a customer id, it has to be the billing
   * row's. Omit it to check the subscription against the row alone. A blank
   * or whitespace value is a refusal, not an omitted id.
   */
  stripeCustomerId?: string;
  /** The meter event the usage worker reports (`STRIPE_METER_EVENT_NAME`). */
  meterEventName: string;
}

/** A subscription the check accepted. The write conditions on the row fields. */
export interface VerifiedContractSubscription {
  ok: true;
  orgId: string;
  /** The subscription id that was checked. The write stores this id. */
  subscriptionId: string;
  /** The billing row's customer, trimmed. The subscription's customer matched it. */
  stripeCustomerId: string;
  /**
   * The exact `stripeCustomerId` attribute. The write conditions on this,
   * including surrounding space, so a trimmed copy cannot miss the row.
   */
  storedStripeCustomerId: string;
  /** Stripe's status at the check. `unpaid` and `past_due` are convertible. */
  stripeStatus: string;
  /**
   * Invoices on this subscription, for a preview of the balance. Not written
   * and not changed. Includes drafts when the subscription is `unpaid`.
   */
  openInvoices: ContractOpenInvoice[];
  /**
   * Exact `subscriptionStatus` attribute. Absent when the row has no such
   * attribute. A blank or padded string is present and is conditioned on.
   */
  subscriptionStatus?: string;
  /** Exact `subscriptionId` attribute. Absent when the row has no such attribute. */
  seenSubscriptionId?: string;
  /** Exact `billingMode` attribute. Absent when the row has no such attribute. */
  billingMode?: string;
}

export interface RefusedContractSubscription {
  ok: false;
  reason: ContractSubscriptionRefusal;
}

export type ContractSubscriptionCheck = VerifiedContractSubscription | RefusedContractSubscription;

export interface ContractBillingRowUpdate {
  UpdateExpression: string;
  ConditionExpression: string;
  ExpressionAttributeValues: Record<string, AttributeValue>;
}

export type ContractCommitResult =
  | { ok: true; openInvoices: ContractOpenInvoice[] }
  | { ok: false; reason: ContractSubscriptionRefusal | ContractRowWriteRefusal };

interface BillingRowSnapshot {
  stripeCustomerId?: string;
  subscriptionStatus?: string;
  subscriptionId?: string;
  billingMode?: string;
  /**
   * True when the raw item has `deletedAt`, whatever DynamoDB type it is.
   * A string reader would miss a boolean or a number and treat the row as live.
   */
  hasDeletedAt: boolean;
}

/**
 * Whether this subscription can be stored as the org's contract.
 *
 * Reads the billing row and the org profile with consistent reads, and
 * retrieves the subscription from Stripe. It writes nothing, including to
 * invoices. The org must not be deleted. The subscription's customer has to
 * be the row's Stripe customer, that customer has to still exist, and the
 * subscription has to be one Stripe is still billing. It also has to have
 * exactly one metered item on `meterEventName`, found by listing every
 * subscription item. Open invoices are returned for the preview.
 */
export async function verifyContractSubscription(
  input: VerifyContractSubscriptionInput,
  deps: ContractSubscriptionDeps,
): Promise<ContractSubscriptionCheck> {
  const meterEventName = requireMeterEventName(input.meterEventName);
  const row = await readBillingRow(input.orgId, deps);
  if (!row) return refused(ContractSubscriptionRefusal.MissingBillingRow);
  if (await isOrgDeleted(input.orgId, row, deps)) {
    return refused(ContractSubscriptionRefusal.OrgDeleting);
  }

  const stripeCustomerId = nonEmpty(row.stripeCustomerId);
  if (!stripeCustomerId || row.stripeCustomerId === undefined) {
    return refused(ContractSubscriptionRefusal.MissingStripeCustomer);
  }
  const supplied = refusalForSuppliedCustomer(input.stripeCustomerId, stripeCustomerId);
  if (supplied) return refused(supplied);

  const owned = await readOwnedSubscription(input.subscriptionId, stripeCustomerId, deps);
  if (!owned.ok) return owned;

  const statusRefusal = refusalForStripeStatus(owned.subscription.status);
  if (statusRefusal) return refused(statusRefusal);

  const meter = await readConfiguredMeter(owned.subscriptionId, meterEventName, deps);
  if (!meter.ok) return meter;

  const openInvoices = await listConvertibleInvoices(
    owned.subscriptionId,
    owned.subscription.status,
    deps,
  );
  if (!isInvoiceList(openInvoices)) return openInvoices;

  return {
    ok: true,
    orgId: input.orgId,
    subscriptionId: owned.subscriptionId,
    stripeCustomerId,
    storedStripeCustomerId: row.stripeCustomerId,
    stripeStatus: owned.subscription.status,
    openInvoices,
    ...optionalRowFields(row),
  };
}

/**
 * Whether two checks saw the same subscription and the same billing row.
 *
 * An execute-time re-check has to match the first check. A difference means
 * the subscription changed in between, and the write must not run. Open
 * invoices are a preview of the balance, so a payment landing between the
 * two checks does not count as the subscription changing.
 */
export function isSameVerifiedContractSubscription(
  first: VerifiedContractSubscription,
  second: VerifiedContractSubscription,
): boolean {
  return (
    first.orgId === second.orgId &&
    first.subscriptionId === second.subscriptionId &&
    first.stripeCustomerId === second.stripeCustomerId &&
    first.storedStripeCustomerId === second.storedStripeCustomerId &&
    first.stripeStatus === second.stripeStatus &&
    first.subscriptionStatus === second.subscriptionStatus &&
    first.seenSubscriptionId === second.seenSubscriptionId &&
    first.billingMode === second.billingMode
  );
}

function requireMeterEventName(meterEventName: string): string {
  const trimmed = meterEventName.trim();
  if (!trimmed) throw new Error('STRIPE_METER_EVENT_NAME is not set');
  return trimmed;
}

/** A Stripe subscription id: `sub_` plus letters and digits. */
export function isContractSubscriptionId(id: string): boolean {
  return /^sub_[A-Za-z0-9]+$/.test(id);
}

/**
 * BillingTable key `ORG#{orgId}` / `SUBSCRIPTION`.
 *
 * Written out here so this module does not import the subscription store,
 * which constructs an SST-backed DynamoDB client. Callers outside Lambda,
 * including the manual-billing script, pass their own client and table. The
 * key is the one `SubscriptionKeys` builds.
 */
export function billingKey(orgId: string): { pk: AttributeValue; sk: AttributeValue } {
  return { pk: { S: `ORG#${orgId}` }, sk: { S: 'SUBSCRIPTION' } };
}

/** UserInfoTable key `ORG#{orgId}` / `PROFILE`, the row that carries `deleting`. */
export function profileKey(orgId: string): { pk: AttributeValue; sk: AttributeValue } {
  return { pk: { S: `ORG#${orgId}` }, sk: { S: 'PROFILE' } };
}

async function readBillingRow(
  orgId: string,
  deps: ContractSubscriptionDeps,
): Promise<BillingRowSnapshot | undefined> {
  const { Item } = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.billingTableName,
      Key: billingKey(orgId),
      ConsistentRead: true,
    }),
  );
  if (!Item) return undefined;
  const raw = unmarshall(Item);
  return {
    stripeCustomerId: readString(raw.stripeCustomerId),
    subscriptionStatus: readString(raw.subscriptionStatus),
    subscriptionId: readString(raw.subscriptionId),
    billingMode: readString(raw.billingMode),
    hasDeletedAt: Object.hasOwn(Item, 'deletedAt'),
  };
}

/**
 * The account deletion fence, read before any Stripe call so a dry run
 * refuses too.
 *
 * Account deletion sets `deleting` to boolean true on UserInfoTable
 * `ORG#{orgId}` / `PROFILE` and never clears it. Any present `deleting`
 * attribute is that fence, whatever its type. Any present `deletedAt` on
 * the billing row is the scrub's terminal stamp, including a blank string
 * or a non-string type. A missing profile cannot show the org is still live.
 */
async function isOrgDeleted(
  orgId: string,
  row: BillingRowSnapshot,
  deps: ContractSubscriptionDeps,
): Promise<boolean> {
  if (row.hasDeletedAt) return true;
  const { Item } = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.userInfoTableName,
      Key: profileKey(orgId),
      ConsistentRead: true,
    }),
  );
  if (!Item) return true;
  return Object.hasOwn(Item, 'deleting');
}

function optionalRowFields(
  row: BillingRowSnapshot,
): Pick<VerifiedContractSubscription, 'subscriptionStatus' | 'seenSubscriptionId' | 'billingMode'> {
  return {
    ...(row.subscriptionStatus !== undefined ? { subscriptionStatus: row.subscriptionStatus } : {}),
    ...(row.subscriptionId !== undefined ? { seenSubscriptionId: row.subscriptionId } : {}),
    ...(row.billingMode !== undefined ? { billingMode: row.billingMode } : {}),
  };
}

type OwnedSubscription =
  | { ok: true; subscription: Stripe.Subscription; subscriptionId: string }
  | RefusedContractSubscription;

async function readOwnedSubscription(
  subscriptionId: string,
  stripeCustomerId: string,
  deps: ContractSubscriptionDeps,
): Promise<OwnedSubscription> {
  const id = subscriptionId.trim();
  if (!isContractSubscriptionId(id))
    return refused(ContractSubscriptionRefusal.InvalidSubscriptionId);
  const subscription = await readSubscription(id, deps);
  if (!subscription) return refused(ContractSubscriptionRefusal.SubscriptionMissing);
  if (stripeCustomerIdOf(subscription.customer) !== stripeCustomerId) {
    return refused(ContractSubscriptionRefusal.WrongCustomer);
  }
  const customer = await readCustomer(stripeCustomerId, deps);
  if (customer === 'missing') return refused(ContractSubscriptionRefusal.CustomerMissing);
  if (isDeletedCustomer(customer)) return refused(ContractSubscriptionRefusal.CustomerDeleted);
  return { ok: true, subscription, subscriptionId: id };
}

async function readSubscription(
  subscriptionId: string,
  deps: ContractSubscriptionDeps,
): Promise<Stripe.Subscription | undefined> {
  try {
    return await deps.stripe.subscriptions.retrieve(subscriptionId);
  } catch (error) {
    if (deps.isResourceMissing(error)) return undefined;
    throw error;
  }
}

async function readCustomer(
  customerId: string,
  deps: ContractSubscriptionDeps,
): Promise<Stripe.Customer | Stripe.DeletedCustomer | 'missing'> {
  try {
    return await deps.stripe.customers.retrieve(customerId);
  } catch (error) {
    if (deps.isResourceMissing(error)) return 'missing';
    throw error;
  }
}

/**
 * Statuses Stripe is still billing.
 *
 * Anything else is refused, including a status Stripe adds later. `canceled`
 * has ended, so it is named on its own. `unpaid` and `past_due` stay in the
 * set: their invoices are returned and left open.
 */
const CONVERTIBLE_STRIPE_STATUSES: ReadonlySet<string> = new Set([
  'trialing',
  'active',
  'past_due',
  'unpaid',
]);

function refusalForStripeStatus(status: string): ContractSubscriptionRefusal | undefined {
  if (CONVERTIBLE_STRIPE_STATUSES.has(status)) return undefined;
  if (status === 'canceled') return ContractSubscriptionRefusal.SubscriptionEnded;
  return ContractSubscriptionRefusal.SubscriptionNotConvertible;
}

function isDeletedCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): customer is Stripe.DeletedCustomer {
  return 'deleted' in customer && customer.deleted === true;
}

/** The refusal, or ok when the one metered item, across every page, bills an active `meterEventName`. */
async function readConfiguredMeter(
  subscriptionId: string,
  meterEventName: string,
  deps: ContractSubscriptionDeps,
): Promise<{ ok: true } | RefusedContractSubscription> {
  const items = await listSubscriptionItems(subscriptionId, deps);
  if (!isItemList(items)) return items;
  const metered = listMeteredSubscriptionItems(items);
  if (metered.length > 1) return refused(ContractSubscriptionRefusal.AmbiguousMeteredItem);
  const item = metered[0];
  if (!item) return refused(ContractSubscriptionRefusal.MeteredItemMissing);

  const meterId = meterIdOf(item);
  if (!meterId) return refused(ContractSubscriptionRefusal.MeterMissing);
  return readActiveMeter(meterId, meterEventName, deps);
}

function meterIdOf(item: Stripe.SubscriptionItem): string | undefined {
  const meter = item.price?.recurring?.meter;
  return typeof meter === 'string' && meter.length > 0 ? meter : undefined;
}

async function listSubscriptionItems(
  subscriptionId: string,
  deps: ContractSubscriptionDeps,
): Promise<Stripe.SubscriptionItem[] | RefusedContractSubscription> {
  try {
    return await collectStripePages((startingAfter) =>
      deps.stripe.subscriptionItems.list({
        subscription: subscriptionId,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      return refused(ContractSubscriptionRefusal.StripePageIncomplete);
    }
    throw error;
  }
}

function isItemList(
  items: Stripe.SubscriptionItem[] | RefusedContractSubscription,
): items is Stripe.SubscriptionItem[] {
  return Array.isArray(items);
}

async function readActiveMeter(
  meterId: string,
  meterEventName: string,
  deps: ContractSubscriptionDeps,
): Promise<{ ok: true } | RefusedContractSubscription> {
  let meter: { event_name: string; status?: string | null };
  try {
    meter = await deps.stripe.billing.meters.retrieve(meterId);
  } catch (error) {
    if (deps.isResourceMissing(error)) return refused(ContractSubscriptionRefusal.MeterMissing);
    throw error;
  }
  if (meter.status !== 'active') {
    return refused(ContractSubscriptionRefusal.MeterDeactivated);
  }
  if (meter.event_name !== meterEventName)
    return refused(ContractSubscriptionRefusal.MeterMismatch);
  return { ok: true };
}

/**
 * Invoices on this subscription. Drafts are included only for `unpaid`.
 *
 * The list calls cannot void, delete, or forgive an invoice.
 */
async function listConvertibleInvoices(
  subscriptionId: string,
  stripeStatus: string,
  deps: ContractSubscriptionDeps,
): Promise<ContractOpenInvoice[] | RefusedContractSubscription> {
  const open = await listInvoices(subscriptionId, 'open', deps);
  if (!isInvoiceList(open)) return open;
  if (stripeStatus !== 'unpaid') return open;
  const drafts = await listInvoices(subscriptionId, 'draft', deps);
  if (!isInvoiceList(drafts)) return drafts;
  return [...open, ...drafts];
}

function isInvoiceList(
  invoices: ContractOpenInvoice[] | RefusedContractSubscription,
): invoices is ContractOpenInvoice[] {
  return Array.isArray(invoices);
}

async function listInvoices(
  subscriptionId: string,
  status: 'open' | 'draft',
  deps: ContractSubscriptionDeps,
): Promise<ContractOpenInvoice[] | RefusedContractSubscription> {
  try {
    const invoices = await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    return invoices.flatMap((invoice) => {
      const kept = toOpenInvoice(invoice, status);
      return kept ? [kept] : [];
    });
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      return refused(ContractSubscriptionRefusal.StripePageIncomplete);
    }
    throw error;
  }
}

function toOpenInvoice(
  invoice: ListedInvoice,
  status: 'open' | 'draft',
): ContractOpenInvoice | undefined {
  if (invoice.status !== status) return undefined;
  const dueDate =
    invoice.due_date !== null && invoice.due_date > 0
      ? new Date(invoice.due_date * 1000).toISOString()
      : undefined;
  return {
    id: invoice.id,
    amount: invoice.amount_remaining,
    currency: invoice.currency,
    status,
    ...(dueDate ? { dueDate } : {}),
  };
}

function refusalForSuppliedCustomer(
  supplied: string | undefined,
  rowCustomerId: string,
): ContractSubscriptionRefusal | undefined {
  if (supplied === undefined) return undefined;
  const trimmed = supplied.trim();
  if (!trimmed) return ContractSubscriptionRefusal.SuppliedCustomerBlank;
  if (trimmed !== rowCustomerId) return ContractSubscriptionRefusal.SuppliedCustomerDiffers;
  return undefined;
}

function refused(reason: ContractSubscriptionRefusal): RefusedContractSubscription {
  return { ok: false, reason };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
