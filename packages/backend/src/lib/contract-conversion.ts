// Whether a Stripe subscription may be stored as an org's contract, and the
// one billing-row write that records it.
//
// The check reads the row and Stripe and writes nothing. A missing Stripe
// customer on the row is a refusal, not a match. The write sets `billingMode`
// and `subscriptionId` together and does not call Stripe. A caller that tags
// the subscription or the customer `billing_mode=contract` does that only
// after the write succeeds. Tagging first would leave Stripe calling the
// account a contract while the row still names another subscription.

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
  MissingStripeCustomer: 'missing_stripe_customer',
  SuppliedCustomerDiffers: 'supplied_customer_differs',
  SubscriptionMissing: 'subscription_missing',
  WrongCustomer: 'wrong_customer',
  CustomerDeleted: 'customer_deleted',
  CustomerMissing: 'customer_missing',
  SubscriptionEnded: 'subscription_ended',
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

/**
 * The Stripe reads the check needs. Retrieve only: this module never updates
 * a subscription, a customer, or a meter.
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
}

export interface ContractSubscriptionDeps {
  dynamo: DynamoDBClient;
  billingTableName: string;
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

/** A subscription the check accepted. The write conditions on these fields. */
export interface VerifiedContractSubscription {
  ok: true;
  orgId: string;
  /** The subscription id that was checked. The write stores this id. */
  subscriptionId: string;
  /** The billing row's customer. The subscription's customer matched it. */
  stripeCustomerId: string;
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
}

/**
 * Whether this subscription can be stored as the org's contract.
 *
 * Reads the billing row with a consistent read and retrieves the subscription
 * from Stripe. It writes nothing. The subscription's customer has to be the
 * row's Stripe customer, that customer has to still exist, and the
 * subscription must not have ended. It also has to have exactly one metered
 * item on `meterEventName`.
 */
export async function verifyContractSubscription(
  input: VerifyContractSubscriptionInput,
  deps: ContractSubscriptionDeps,
): Promise<ContractSubscriptionCheck> {
  const meterEventName = input.meterEventName.trim();
  if (!meterEventName) throw new Error('STRIPE_METER_EVENT_NAME is not set');

  const row = await readBillingRow(input.orgId, deps);
  if (!row) return refused(ContractSubscriptionRefusal.MissingBillingRow);

  const stripeCustomerId = nonEmpty(row.stripeCustomerId);
  if (!stripeCustomerId) return refused(ContractSubscriptionRefusal.MissingStripeCustomer);

  const suppliedCustomerId = nonEmpty(input.stripeCustomerId);
  if (suppliedCustomerId && suppliedCustomerId !== stripeCustomerId) {
    return refused(ContractSubscriptionRefusal.SuppliedCustomerDiffers);
  }

  const subscriptionId = input.subscriptionId.trim();
  if (!subscriptionId) return refused(ContractSubscriptionRefusal.SubscriptionMissing);

  const subscription = await readSubscription(subscriptionId, deps);
  if (!subscription) return refused(ContractSubscriptionRefusal.SubscriptionMissing);
  if (stripeCustomerIdOf(subscription.customer) !== stripeCustomerId) {
    return refused(ContractSubscriptionRefusal.WrongCustomer);
  }

  const customer = await readCustomer(stripeCustomerId, deps);
  if (customer === 'missing') return refused(ContractSubscriptionRefusal.CustomerMissing);
  if (isDeletedCustomer(customer)) return refused(ContractSubscriptionRefusal.CustomerDeleted);
  if (isEndedSubscription(subscription)) {
    return refused(ContractSubscriptionRefusal.SubscriptionEnded);
  }

  const meter = await readConfiguredMeter(subscription, meterEventName, deps);
  if (typeof meter !== 'string') return meter;

  return {
    ok: true,
    orgId: input.orgId,
    subscriptionId,
    stripeCustomerId,
    ...optionalRowFields(row),
  };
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
}

/**
 * The update that marks the row as a contract.
 *
 * Status becomes `manual` when it is not already. A manual row's status is
 * left as it is. The condition names the status, customer, and subscription
 * id from the check, so a row that changed in between is not updated.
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

  const statusSet = settingStatus ? 'subscriptionStatus = :to, ' : '';
  return {
    UpdateExpression:
      `SET ${statusSet}billingMode = :billingMode, subscriptionId = :subscriptionId, updatedAt = :now ` +
      'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt',
    ConditionExpression:
      'attribute_exists(pk) AND attribute_not_exists(deletedAt) AND ' +
      `${statusCondition} AND stripeCustomerId = :stripeCustomerId AND ${seenSubscriptionCondition}`,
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
  };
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
 * The subscription has ended.
 *
 * `canceled` and `incomplete_expired` are the statuses Stripe has closed.
 * `incomplete` is still payable, so it is not one of them.
 */
function isEndedSubscription(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'canceled' || subscription.status === 'incomplete_expired';
}

function isDeletedCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): customer is Stripe.DeletedCustomer {
  return 'deleted' in customer && customer.deleted === true;
}

/** The refusal, or the meter id when the one metered item bills `meterEventName`. */
async function readConfiguredMeter(
  subscription: Stripe.Subscription,
  meterEventName: string,
  deps: ContractSubscriptionDeps,
): Promise<string | RefusedContractSubscription> {
  if (hasAmbiguousMeteredPrice(subscription)) {
    return refused(ContractSubscriptionRefusal.AmbiguousMeteredItem);
  }
  const item = meteredSubscriptionItem(subscription);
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
  return meterId;
}

function meterIdOf(item: Stripe.SubscriptionItem): string | undefined {
  const meter = item.price?.recurring?.meter;
  return typeof meter === 'string' && meter.length > 0 ? meter : undefined;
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
