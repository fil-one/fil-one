// Whether a Stripe subscription may be stored as an org's contract, and the
// one billing-row write that records it.
//
// The check reads the billing row, the org profile's deletion fence, and
// Stripe, and writes nothing. A missing Stripe customer on the row is a
// refusal, not a match. Open invoices are listed so a preview can show the
// balance. This module has no call that voids, deletes, or marks an invoice
// uncollectible. The write sets `billingMode` and `subscriptionId` together
// and does not call Stripe. A caller that tags the subscription or the
// customer `billing_mode=contract` does that only after the write succeeds.
// Tagging first would leave Stripe calling the account a contract while the
// row still names another subscription.

import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';
import type Stripe from 'stripe';

import {
  hasAmbiguousMeteredPrice,
  meteredSubscriptionItem,
  stripeCustomerIdOf,
} from './contract-billing.ts';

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
  SuppliedCustomerDiffers: 'supplied_customer_differs',
  SubscriptionMissing: 'subscription_missing',
  WrongCustomer: 'wrong_customer',
  CustomerDeleted: 'customer_deleted',
  CustomerMissing: 'customer_missing',
  SubscriptionEnded: 'subscription_ended',
  SubscriptionNotConvertible: 'subscription_not_convertible',
  MeteredItemMissing: 'metered_item_missing',
  AmbiguousMeteredItem: 'ambiguous_metered_item',
  MeterMissing: 'meter_missing',
  MeterMismatch: 'meter_mismatch',
} as const;
export type ContractSubscriptionRefusal =
  (typeof ContractSubscriptionRefusal)[keyof typeof ContractSubscriptionRefusal];

/** The conditional write lost. The row changed, or teardown scrubbed it. */
export const ContractRowWriteRefusal = {
  ConcurrentChange: 'concurrent_change',
} as const;
export type ContractRowWriteRefusal =
  (typeof ContractRowWriteRefusal)[keyof typeof ContractRowWriteRefusal];

const REFUSAL_MESSAGES: Record<ContractSubscriptionRefusal, string> = {
  [ContractSubscriptionRefusal.MissingBillingRow]: 'The org has no billing row.',
  [ContractSubscriptionRefusal.OrgDeleting]: 'The org is deleted or being deleted.',
  [ContractSubscriptionRefusal.MissingStripeCustomer]:
    'The billing row has no Stripe customer. A missing customer is not a match.',
  [ContractSubscriptionRefusal.SuppliedCustomerDiffers]:
    'The Stripe customer does not match the billing row.',
  [ContractSubscriptionRefusal.SubscriptionMissing]: 'Stripe has no subscription with that id.',
  [ContractSubscriptionRefusal.WrongCustomer]:
    'The subscription belongs to a different Stripe customer.',
  [ContractSubscriptionRefusal.CustomerDeleted]: 'The Stripe customer is deleted.',
  [ContractSubscriptionRefusal.CustomerMissing]:
    "Stripe has no customer with the billing row's id.",
  [ContractSubscriptionRefusal.SubscriptionEnded]: 'The subscription has ended.',
  [ContractSubscriptionRefusal.SubscriptionNotConvertible]:
    'The subscription is incomplete, incomplete_expired, or paused, so it cannot be converted.',
  [ContractSubscriptionRefusal.MeteredItemMissing]: 'The subscription has no metered item.',
  [ContractSubscriptionRefusal.AmbiguousMeteredItem]:
    'The subscription has more than one metered item.',
  [ContractSubscriptionRefusal.MeterMissing]:
    'The metered item has no meter the usage worker reports to.',
  [ContractSubscriptionRefusal.MeterMismatch]: 'The metered item is not on the configured meter.',
};

export function contractSubscriptionRefusalMessage(reason: ContractSubscriptionRefusal): string {
  return REFUSAL_MESSAGES[reason];
}

/** An open invoice still owed by the customer. Listed, never changed. */
export interface ContractOpenInvoice {
  id: string;
  /** Unpaid balance in `currency`'s minor unit (`amount_remaining`). */
  amount: number;
  currency: string;
  /** ISO-8601 due date. Absent when the invoice has none. */
  dueDate?: string;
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
    retrieve: (id: string) => Promise<Stripe.Subscription>;
  };
  customers: {
    retrieve: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
  };
  billing: {
    meters: {
      retrieve: (id: string) => Promise<{ event_name: string }>;
    };
  };
  subscriptionItems: {
    list: (params: {
      subscription: string;
      limit?: number;
      starting_after?: string;
    }) => Promise<{ data: Stripe.SubscriptionItem[]; has_more: boolean }>;
  };
  invoices: {
    list: (params: {
      customer: string;
      status: 'open';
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
   * row's. Omit it to check the subscription against the row alone.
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
  /** The billing row's customer. The subscription's customer matched it. */
  stripeCustomerId: string;
  /** Stripe's status at the check. `unpaid` and `past_due` are convertible. */
  stripeStatus: string;
  /** Open invoices, for a preview of the balance. Not written, not changed. */
  openInvoices: ContractOpenInvoice[];
  /** Status on the consistent read. Absent when the row has none. */
  subscriptionStatus?: string;
  /** Subscription id on the row at the read. Absent when the row has none. */
  seenSubscriptionId?: string;
  /** Present when the row is already marked, so a second run can see that. */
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

export type ContractBillingRowWriteResult =
  | { ok: true }
  | { ok: false; reason: ContractRowWriteRefusal };

interface BillingRowSnapshot {
  stripeCustomerId?: string;
  subscriptionStatus?: string;
  subscriptionId?: string;
  billingMode?: string;
  deletedAt?: string;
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
  if (!stripeCustomerId) return refused(ContractSubscriptionRefusal.MissingStripeCustomer);
  const suppliedCustomerId = nonEmpty(input.stripeCustomerId);
  if (suppliedCustomerId && suppliedCustomerId !== stripeCustomerId) {
    return refused(ContractSubscriptionRefusal.SuppliedCustomerDiffers);
  }

  const owned = await readOwnedSubscription(input.subscriptionId, stripeCustomerId, deps);
  if (!owned.ok) return owned;

  const statusRefusal = refusalForStripeStatus(owned.subscription.status);
  if (statusRefusal) return refused(statusRefusal);

  const meter = await readConfiguredMeter(owned.subscriptionId, meterEventName, deps);
  if (!meter.ok) return meter;

  return {
    ok: true,
    orgId: input.orgId,
    subscriptionId: owned.subscriptionId,
    stripeCustomerId,
    stripeStatus: owned.subscription.status,
    openInvoices: await listOpenInvoices(stripeCustomerId, deps),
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
    first.stripeStatus === second.stripeStatus &&
    first.subscriptionStatus === second.subscriptionStatus &&
    first.seenSubscriptionId === second.seenSubscriptionId &&
    first.billingMode === second.billingMode
  );
}

/**
 * The fields the contract write conditions on and stores.
 *
 * `orgId` is not one of them: the caller already knows which row it is writing.
 */
export interface ContractRowWriteInput {
  /** The subscription id the check accepted. The write stores this id. */
  subscriptionId: string;
  stripeCustomerId: string;
  /** Status on the consistent read. Absent when the row has none. */
  subscriptionStatus?: string;
  /** Subscription id on the row at the read. Absent when the row has none. */
  seenSubscriptionId?: string;
  /** Billing mode on the row at the read. Absent when the row has none. */
  billingMode?: string;
}

/**
 * The update that marks the row as a contract.
 *
 * Status becomes `manual` when it is not already. A manual row's status is
 * left as it is. The condition names the status, customer, subscription id,
 * and billing mode from the check, so a row that changed in between is not
 * updated.
 */
export function buildContractBillingRowUpdate(
  verified: ContractRowWriteInput,
  now: Date,
): ContractBillingRowUpdate {
  const settingStatus = verified.subscriptionStatus !== SubscriptionStatus.Manual;
  const values: Record<string, AttributeValue> = {};
  if (settingStatus) values[':to'] = { S: SubscriptionStatus.Manual };
  values[':billingMode'] = { S: BillingMode.Contract };
  values[':subscriptionId'] = { S: verified.subscriptionId };
  values[':now'] = { S: now.toISOString() };

  const statusCondition = verified.subscriptionStatus
    ? 'subscriptionStatus = :from'
    : 'attribute_not_exists(subscriptionStatus)';
  if (verified.subscriptionStatus) values[':from'] = { S: verified.subscriptionStatus };
  values[':stripeCustomerId'] = { S: verified.stripeCustomerId };

  const seenSubscriptionCondition = verified.seenSubscriptionId
    ? 'subscriptionId = :seenSubscriptionId'
    : 'attribute_not_exists(subscriptionId)';
  if (verified.seenSubscriptionId) {
    values[':seenSubscriptionId'] = { S: verified.seenSubscriptionId };
  }

  const seenBillingMode = seenBillingModeCondition(verified.billingMode);
  if (seenBillingMode.value) values[':seenBillingMode'] = seenBillingMode.value;

  const statusSet = settingStatus ? 'subscriptionStatus = :to, ' : '';
  return {
    UpdateExpression:
      `SET ${statusSet}billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now ` +
      'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
    ConditionExpression:
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND ' +
      `${statusCondition} AND stripeCustomerId = :stripeCustomerId AND ` +
      `${seenSubscriptionCondition} AND ${seenBillingMode.condition}`,
    ExpressionAttributeValues: values,
  };
}

/**
 * Writes the verified subscription onto the billing row.
 *
 * One conditional update. It does not read Stripe and it does not tag
 * `billing_mode`. Callers re-check with {@link verifyContractSubscription}
 * immediately before this, and tag Stripe only after it returns ok.
 */
export async function writeContractBillingRow(
  verified: VerifiedContractSubscription,
  deps: { dynamo: DynamoDBClient; billingTableName: string; now: Date },
): Promise<ContractBillingRowWriteResult> {
  try {
    await deps.dynamo.send(
      new UpdateItemCommand({
        TableName: deps.billingTableName,
        Key: billingKey(verified.orgId),
        ...buildContractBillingRowUpdate(verified, deps.now),
      }),
    );
  } catch (error) {
    if (isConditionalCheckFailure(error)) {
      return { ok: false, reason: ContractRowWriteRefusal.ConcurrentChange };
    }
    throw error;
  }
  return { ok: true };
}

function requireMeterEventName(meterEventName: string): string {
  const trimmed = meterEventName.trim();
  if (!trimmed) throw new Error('STRIPE_METER_EVENT_NAME is not set');
  return trimmed;
}

/**
 * BillingTable key `ORG#{orgId}` / `SUBSCRIPTION`.
 *
 * Written out here so this module does not import the subscription store,
 * which constructs an SST-backed DynamoDB client. Callers outside Lambda,
 * including the manual-billing script, pass their own client and table. The
 * key is the one `SubscriptionKeys` builds.
 */
function billingKey(orgId: string): { pk: AttributeValue; sk: AttributeValue } {
  return { pk: { S: `ORG#${orgId}` }, sk: { S: 'SUBSCRIPTION' } };
}

/** UserInfoTable key `ORG#{orgId}` / `PROFILE`, the row that carries `deleting`. */
function profileKey(orgId: string): { pk: AttributeValue; sk: AttributeValue } {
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
    deletedAt: readString(raw.deletedAt),
  };
}

/**
 * The account deletion fence, read before any Stripe call so a dry run
 * refuses too.
 *
 * `deleting` on the org profile is the fence account deletion raises and
 * never lowers. `deletedAt` on the billing row is the scrub's terminal
 * stamp. A missing profile cannot show the org is still live.
 */
async function isOrgDeleted(
  orgId: string,
  row: BillingRowSnapshot,
  deps: ContractSubscriptionDeps,
): Promise<boolean> {
  if (nonEmpty(row.deletedAt)) return true;
  const { Item } = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.userInfoTableName,
      Key: profileKey(orgId),
      ConsistentRead: true,
    }),
  );
  if (!Item) return true;
  return unmarshall(Item).deleting === true;
}

function optionalRowFields(
  row: BillingRowSnapshot,
): Pick<VerifiedContractSubscription, 'subscriptionStatus' | 'seenSubscriptionId' | 'billingMode'> {
  return {
    ...(nonEmpty(row.subscriptionStatus)
      ? { subscriptionStatus: nonEmpty(row.subscriptionStatus) }
      : {}),
    ...(nonEmpty(row.subscriptionId) ? { seenSubscriptionId: nonEmpty(row.subscriptionId) } : {}),
    ...(nonEmpty(row.billingMode) ? { billingMode: nonEmpty(row.billingMode) } : {}),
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
  if (!id) return refused(ContractSubscriptionRefusal.SubscriptionMissing);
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
 * A status Stripe is not billing.
 *
 * `canceled` has ended. The set is the statuses that never became payable,
 * plus paused. `unpaid` and `past_due` stay convertible: Stripe is still
 * billing them, and their open invoices are returned and left open.
 */
function refusalForStripeStatus(status: string): ContractSubscriptionRefusal | undefined {
  if (status === 'canceled') return ContractSubscriptionRefusal.SubscriptionEnded;
  if (NOT_CONVERTIBLE_STATUSES.has(status)) {
    return ContractSubscriptionRefusal.SubscriptionNotConvertible;
  }
  return undefined;
}

const NOT_CONVERTIBLE_STATUSES: ReadonlySet<string> = new Set([
  'incomplete',
  'incomplete_expired',
  'paused',
]);

function isDeletedCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): customer is Stripe.DeletedCustomer {
  return 'deleted' in customer && customer.deleted === true;
}

/** The refusal, or ok when the one metered item, across every page, bills `meterEventName`. */
async function readConfiguredMeter(
  subscriptionId: string,
  meterEventName: string,
  deps: ContractSubscriptionDeps,
): Promise<{ ok: true } | RefusedContractSubscription> {
  const items = await listSubscriptionItems(subscriptionId, deps);
  // The helpers read `items.data` only. These pages are every item. The
  // subscription retrieve's own list is a single page and is not the check.
  const listed = { items: { data: items } } as Stripe.Subscription;
  if (hasAmbiguousMeteredPrice(listed)) {
    return refused(ContractSubscriptionRefusal.AmbiguousMeteredItem);
  }
  const item = meteredSubscriptionItem(listed);
  if (!item) return refused(ContractSubscriptionRefusal.MeteredItemMissing);

  const meterId = meterIdOf(item);
  if (!meterId) return refused(ContractSubscriptionRefusal.MeterMissing);

  let eventName: string;
  try {
    eventName = (await deps.stripe.billing.meters.retrieve(meterId)).event_name;
  } catch (error) {
    if (deps.isResourceMissing(error)) return refused(ContractSubscriptionRefusal.MeterMissing);
    throw error;
  }
  if (eventName !== meterEventName) return refused(ContractSubscriptionRefusal.MeterMismatch);
  return { ok: true };
}

function meterIdOf(item: Stripe.SubscriptionItem): string | undefined {
  const meter = item.price?.recurring?.meter;
  return typeof meter === 'string' && meter.length > 0 ? meter : undefined;
}

async function listSubscriptionItems(
  subscriptionId: string,
  deps: ContractSubscriptionDeps,
): Promise<Stripe.SubscriptionItem[]> {
  return collectPages((startingAfter) =>
    deps.stripe.subscriptionItems.list({
      subscription: subscriptionId,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
}

/** Open invoices only. The list call cannot void, delete, or forgive one. */
async function listOpenInvoices(
  customerId: string,
  deps: ContractSubscriptionDeps,
): Promise<ContractOpenInvoice[]> {
  const invoices = await collectPages((startingAfter) =>
    deps.stripe.invoices.list({
      customer: customerId,
      status: 'open',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
  return invoices.flatMap((invoice) => {
    const open = toOpenInvoice(invoice);
    return open ? [open] : [];
  });
}

function toOpenInvoice(invoice: ListedInvoice): ContractOpenInvoice | undefined {
  if (invoice.status !== 'open') return undefined;
  const dueDate =
    invoice.due_date !== null && invoice.due_date > 0
      ? new Date(invoice.due_date * 1000).toISOString()
      : undefined;
  return {
    id: invoice.id,
    amount: invoice.amount_remaining,
    currency: invoice.currency,
    ...(dueDate ? { dueDate } : {}),
  };
}

async function collectPages<T extends { id?: string }>(
  listPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more: boolean }>,
): Promise<T[]> {
  const collected: T[] = [];
  let startingAfter: string | undefined;
  do {
    const page = await listPage(startingAfter);
    collected.push(...page.data);
    const lastId = page.data.at(-1)?.id;
    startingAfter = page.has_more && lastId ? lastId : undefined;
  } while (startingAfter);
  return collected;
}

function seenBillingModeCondition(billingMode: string | undefined): {
  condition: string;
  value?: AttributeValue;
} {
  if (!billingMode) return { condition: 'attribute_not_exists(billingMode)' };
  return { condition: 'billingMode = :seenBillingMode', value: { S: billingMode } };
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

function isConditionalCheckFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}
