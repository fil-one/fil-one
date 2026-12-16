import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type Stripe from 'stripe';
import { Resource } from 'sst';
import { SubscriptionStatus } from '@filone/shared';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import {
  classifyContractInvoice,
  billingRowCouldBeContract,
  collectSubscriptionPages,
  isApprovedContractStop,
  isContractBillingRow,
  isSelfServeCardFailure,
  isStripeContractBillingMode,
  isTaggedContractSibling,
  stripeCustomerIdOf,
  subscriptionStatusWouldReduceAccess,
  subscriptionUpdateMustReadContractCustomer,
} from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { startDeletionFromStripe } from '../lib/deletion-from-stripe.ts';
import { getDynamoClient } from '../lib/ddb-client.ts';
import { emitDunningEscalation } from '../lib/stripe-webhook-metrics.ts';
import { getStripeClient, isStripeResourceMissing } from '../lib/stripe-client.ts';
import {
  CONTRACT_MARK_PROJECTION,
  findSubscriptionByStripeCustomerId,
  GRACE_STATE_PROJECTION,
  getSubscription,
  isConditionalCheckFailure,
} from '../lib/subscription-store.ts';
import { extendHeldContractTrial, unconvertedPastDueCanRecover } from './contract-account-guard.ts';
import type { SubscriptionRecord } from '../lib/dynamo-records.ts';

export function isDeletedStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): customer is Stripe.DeletedCustomer {
  return 'deleted' in customer && customer.deleted === true;
}

/**
 * Leave the account alone when this deletion is a contract's, or a leftover
 * trial beside one.
 *
 * A `billing_mode=contract` tag on the subscription always wins, including
 * when the billing row names a different id: that deletion is the contract
 * ending, so it alerts and must not start teardown. A tag on the customer,
 * or a contract row, does the same unless another open subscription carries
 * the contract tag (`active`, `past_due`, `unpaid`, or `trialing`). That
 * sibling is what makes a leftover trial recognizable, including on the live
 * path before a row would enter grace. The id stored on the row is not used.
 *
 * Returns whether the caller must stop. Only the contract's own ending alerts.
 */
export async function alertIfContractCancellation(input: {
  subscription: Stripe.Subscription;
  customer?: Stripe.Customer | Stripe.DeletedCustomer;
  customerId: string;
  orgId?: string;
  stored?: SubscriptionRecord;
}): Promise<boolean> {
  const decision = await classifyContractDeletion(input);
  if (decision === 'ignore') return false;
  if (decision === 'canceled' && !isApprovedContractStop(input.subscription)) {
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.SubscriptionCanceled,
      eventType: 'customer.subscription.deleted',
      orgId: input.orgId,
      customerId: input.customerId,
      subscriptionId: input.subscription.id,
    });
  }
  return true;
}

type ContractDeletion = 'ignore' | 'keep' | 'canceled';

async function classifyContractDeletion(input: {
  subscription: Stripe.Subscription;
  customer?: Stripe.Customer | Stripe.DeletedCustomer;
  customerId: string;
  stored?: SubscriptionRecord;
}): Promise<ContractDeletion> {
  if (isStripeContractBillingMode(input.subscription.metadata)) return 'canceled';
  // Before the grace write, including when neither the customer nor the row
  // is marked as a contract. A tagged sibling means this ending is a leftover.
  if (await customerKeepsAnotherContractSubscription(input.customerId, input.subscription.id)) {
    return 'keep';
  }
  if (!accountLooksLikeContract(input)) return 'ignore';
  return 'canceled';
}

function accountLooksLikeContract(input: {
  customer?: Stripe.Customer | Stripe.DeletedCustomer;
  stored?: SubscriptionRecord;
}): boolean {
  return (
    isStripeContractBillingMode(metadataOf(input.customer)) || isContractBillingRow(input.stored)
  );
}

/**
 * Another subscription that carries the contract tag and is still open,
 * including `paused` and `incomplete`, means this deletion is a leftover.
 *
 * Every page is read. A contract subscription past the first 100 is still
 * the one to keep.
 */
async function customerKeepsAnotherContractSubscription(
  customerId: string,
  endedSubscriptionId: string,
): Promise<boolean> {
  try {
    const subscriptions = await collectSubscriptionPages((startingAfter) =>
      getStripeClient().subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    return subscriptions.some((subscription) =>
      isTaggedContractSibling(subscription, endedSubscriptionId),
    );
  } catch (error) {
    if (isStripeResourceMissing(error)) return false;
    throw error;
  }
}

/**
 * The customer is already gone. A contract is alerted and left in place.
 * Anything else starts the same account teardown `customer.deleted` does.
 */
export async function finishDeletedCustomerSubscription(
  subscription: Stripe.Subscription,
  customerId: string,
): Promise<void> {
  const orgId = resolveOrgId(subscription.metadata);
  const stored = orgId
    ? await getSubscription(orgId, {
        projectionExpression: GRACE_STATE_PROJECTION,
        consistentRead: true,
      })
    : undefined;
  if (
    await alertIfContractCancellation({
      subscription,
      customerId,
      orgId,
      stored,
    })
  ) {
    return;
  }
  // A leftover subscription on a contract row is not account teardown.
  if (isContractBillingRow(stored)) return;

  const userId = subscription.metadata?.userId;
  if (!userId) {
    console.error(
      '[stripe-webhook] subscription.deleted for a deleted customer has no metadata.userId',
      { customerId, subscriptionId: subscription.id },
    );
    return;
  }
  await startDeletionFromStripe({
    userId,
    customerId,
    orgId: subscription.metadata?.orgId,
    caller: 'subscription.deleted',
  });
  emitDunningEscalation({ stage: 'canceled', reason: 'customer_deleted', attemptCount: 0 });
}

export async function handlePaymentFailed(
  invoice: Stripe.Invoice,
  eventId?: string,
): Promise<void> {
  // A payload that is already a contract or an emailed invoice never counts.
  // A self-serve card counts only after the lookups say it is not a contract.
  // A lookup that fails might still be a contract known only from the customer
  // or the billing row, so it is not counted. The event retries, and the event
  // id claims a later count once.
  const selfServeCard = isSelfServeCardFailure(invoice);
  let contract = false;
  await handleContractInvoice(invoice, async (classified) => {
    contract = classified !== undefined;
    if (!classified) return;
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.PaymentFailed,
      eventType: 'invoice.payment_failed',
      orgId: classified.orgId,
      customerId: classified.customerId,
      subscriptionId: classified.subscriptionId,
      invoiceId: invoice.id,
    });
  });
  if (selfServeCard && !contract) await emitSelfServeCardFailureOnce(eventId, invoice);
}

export function handleInvoiceOverdue(invoice: Stripe.Invoice): Promise<void> {
  return handleContractInvoice(invoice, async (classified) => {
    if (!classified) {
      console.info('[stripe-webhook] invoice.overdue is not for a contract', {
        invoiceId: invoice.id,
      });
      return;
    }
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.InvoiceOverdue,
      eventType: 'invoice.overdue',
      orgId: classified.orgId,
      customerId: classified.customerId,
      subscriptionId: classified.subscriptionId,
      invoiceId: invoice.id,
    });
  });
}

/**
 * Classifies an invoice, then runs the event's own work.
 *
 * The callback receives the classification when the invoice is a contract and
 * undefined otherwise. A contract invoice never changes the billing row or
 * the tenant: the callback only alerts.
 */
async function handleContractInvoice(
  invoice: Stripe.Invoice,
  then: (
    classified: Awaited<ReturnType<typeof classifyContractInvoice>> | undefined,
  ) => Promise<void>,
): Promise<void> {
  if (!invoice.customer) return;
  const stripe = getStripeClient();
  const classified = await classifyContractInvoice(invoice, {
    retrieveCustomer: (id) => stripe.customers.retrieve(id),
    retrieveSubscription: (id) => stripe.subscriptions.retrieve(id),
    readBillingRow: (orgId) =>
      getSubscription(orgId, { projectionExpression: GRACE_STATE_PROJECTION }),
    findBillingRowByCustomer: findSubscriptionByStripeCustomerId,
    isResourceMissing: isStripeResourceMissing,
  });
  await then(classified.contract ? classified : undefined);
}

function emitSelfServeCardFailure(invoice: Stripe.Invoice): void {
  const attemptCount = invoice.attempt_count ?? 0;
  emitDunningEscalation({
    stage: attemptCount <= 1 ? 'entered' : 'retry',
    reason: invoice.last_finalization_error?.code ?? 'unknown',
    attemptCount: attemptCount,
  });
}

async function emitSelfServeCardFailureOnce(
  eventId: string | undefined,
  invoice: Stripe.Invoice,
): Promise<void> {
  if (eventId && !(await claimCardFailureMetric(eventId))) return;
  emitSelfServeCardFailure(invoice);
}

/** True when this delivery is the first to count the card. A repeat returns false. */
async function claimCardFailureMetric(eventId: string): Promise<boolean> {
  try {
    await getDynamoClient().send(
      new PutItemCommand({
        TableName: Resource.BillingTable.name,
        Item: marshall({
          pk: `WEBHOOK#${eventId}`,
          sk: 'CARD_FAILURE_METRIC',
          ttl: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
        }),
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (error) {
    if (isConditionalCheckFailure(error)) return false;
    console.error('[stripe-webhook] card failure metric marker failed', eventId, error);
    return true;
  }
}

function metadataOf(
  customer: Stripe.Customer | Stripe.DeletedCustomer | undefined,
): Stripe.Metadata | null | undefined {
  if (!customer || isDeletedStripeCustomer(customer)) return undefined;
  return customer.metadata;
}

function isPastDueOrUnpaid(status: string): boolean {
  return status === 'past_due' || status === 'unpaid';
}

function customerIdOf(
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null | undefined,
): string | undefined {
  if (!customer) return undefined;
  return typeof customer === 'string' ? customer : customer.id;
}

/**
 * A contract subscription update does not write the row's status.
 *
 * past_due and unpaid raise an alert. A cancel without the approved stop
 * marker raises one too. Any other status is left as it
 * is, with a log line and no alert. A trialing update may move `trialEndsAt`
 * later, so the date already on a trialing row cannot expire the trial early.
 */
export async function noteUnchangedContractSubscription(
  subscription: Stripe.Subscription,
  orgId = resolveOrgId(subscription.metadata),
): Promise<void> {
  await extendHeldContractTrial(subscription, orgId);
  if (subscriptionStatusWouldReduceAccess(subscription.status)) {
    await alertPastDueSubscription(subscription, orgId);
    return;
  }
  if (isCancellationScheduled(subscription)) {
    await alertScheduledCancellation(subscription, orgId);
    return;
  }
  console.info('[stripe-webhook] Leaving a contract subscription row unchanged', {
    subscriptionId: subscription.id,
    stripeStatus: subscription.status,
  });
}

/**
 * The status write was refused. When the row is manual and Stripe says
 * past_due or unpaid, or the subscription is set to cancel, that refusal is
 * the contract signal the metadata missed.
 */
export async function alertIfManualPastDueWriteRefused(input: {
  refused: boolean;
  subscription: Stripe.Subscription;
  orgId: string | undefined;
}): Promise<void> {
  const pastDue = isPastDueOrUnpaid(input.subscription.status);
  const scheduled = isCancellationScheduled(input.subscription);
  if (!input.refused || !input.orgId || (!pastDue && !scheduled)) return;
  const stored = await getSubscription(input.orgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  if (stored?.subscriptionStatus !== SubscriptionStatus.Manual) return;
  if (pastDue) await alertPastDueSubscription(input.subscription, input.orgId);
  if (scheduled && (await scheduledCancelShouldAlert(input.subscription, stored))) {
    await alertScheduledCancellation(input.subscription, input.orgId);
  }
}

/**
 * Alert a scheduled cancel for the contract subscription.
 *
 * A leftover beside a tagged contract subscription does not alert, including
 * when the billing row is marked contract or the customer is tagged and this
 * subscription is not active. The subscription's own contract tag still alerts.
 */
async function scheduledCancelShouldAlert(
  subscription: Stripe.Subscription,
  stored: { subscriptionStatus?: string; billingMode?: string } | undefined,
): Promise<boolean> {
  if (isStripeContractBillingMode(subscription.metadata)) return true;
  const customerId = customerIdOf(subscription.customer);
  if (customerId && (await customerKeepsAnotherContractSubscription(customerId, subscription.id))) {
    return false;
  }
  if (isContractBillingRow(stored)) return true;
  if (!customerId) return false;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (!isStripeContractBillingMode(metadataOf(customer))) return false;
  return true;
}

/**
 * Stop a subscription update that must not change a contract's access.
 *
 * A manual row always reads the customer. A self-serve row reads the customer
 * only when this update would reduce access or schedule a cancel. A customer
 * tagged `billing_mode=contract` is then left unwritten, and the contract
 * alert carries the org. A failed customer read throws, so the event retries
 * instead of writing.
 */
export async function holdUpdateWhenBillingRowCouldBeContract(
  subscription: Stripe.Subscription,
  orgId: string,
): Promise<boolean> {
  const stored = await getSubscription(orgId, {
    projectionExpression: CONTRACT_MARK_PROJECTION,
    consistentRead: true,
  });
  // The subscription id on the event is not enough. A subscription for a
  // different Stripe customer must not change this row.
  if (
    stored?.stripeCustomerId &&
    stripeCustomerIdOf(subscription.customer) !== stored.stripeCustomerId
  ) {
    console.warn('[stripe-webhook] Subscription does not belong to the billing row customer', {
      orgId,
      subscriptionId: subscription.id,
      stripeCustomerId: stored.stripeCustomerId,
    });
    return true;
  }
  if (
    !billingRowCouldBeContract(stored) &&
    !subscriptionUpdateMustReadContractCustomer(subscription)
  ) {
    return false;
  }
  return (await holdCustomerTaggedSubscriptionUpdate(subscription)).held;
}

/**
 * Whether this update is a contract's and must not write the billing row.
 *
 * A tag on the subscription is handled by the caller. A tag only on the
 * customer is the same as on the deletion path: this subscription is the
 * contract, unless another open subscription carries the tag, in which case
 * the update is a leftover and is left unwritten and unalerted.
 *
 * The caller uses this when the billing row is manual, when a self-serve
 * update would reduce access, or when the subscription does not name its org
 * and this update would reduce access. When the update is not held,
 * `customer` is the one this call already retrieved, so the caller does not
 * retrieve it again. A past-due row that this subscription has just paid
 * is not held. A cancel date on that recovery reads the customer when the
 * subscription itself is not tagged, and returns that customer. With no
 * cancel date, this call has not retrieved the customer yet. A failed
 * retrieve throws.
 */
export async function holdCustomerTaggedSubscriptionUpdate(
  subscription: Stripe.Subscription,
): Promise<
  { held: true } | { held: false; customer: Stripe.Customer | Stripe.DeletedCustomer | undefined }
> {
  // An active subscription has been paid. A cancel date still reads the
  // customer, and that read must not leave a past-due row locked. The same
  // pass alerts that the recovered subscription is set to cancel.
  if (await unconvertedPastDueCanRecover(subscription)) {
    const customer = await alertCancelScheduledOnContractRecovery(subscription);
    return { held: false, customer };
  }
  const customerId = customerIdOf(subscription.customer);
  if (!customerId) return { held: false, customer: undefined };
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (!isStripeContractBillingMode(metadataOf(customer))) return { held: false, customer };
  if (await customerKeepsAnotherContractSubscription(customerId, subscription.id)) {
    return { held: true };
  }
  await noteUnchangedContractSubscription(
    subscription,
    resolveOrgId(subscription.metadata, metadataOf(customer)),
  );
  return { held: true };
}

function isCancellationScheduled(subscription: Stripe.Subscription): boolean {
  if (subscription.cancel_at_period_end === true) return true;
  return typeof subscription.cancel_at === 'number' && subscription.cancel_at > 0;
}

/**
 * A recovery that writes the row active while a cancel date is set.
 *
 * The row has to leave past_due or the account stays read-only. The cancel
 * date is still a contract alert. A subscription that is not a contract,
 * including a self-serve row paid with `cancel_at` set, is not alerted. When
 * the subscription itself is not tagged, the customer is read to see the tag
 * and returned so the caller does not retrieve it again.
 */
export async function alertCancelScheduledOnContractRecovery(
  subscription: Stripe.Subscription,
): Promise<Stripe.Customer | Stripe.DeletedCustomer | undefined> {
  if (!isCancellationScheduled(subscription)) return undefined;
  if (isStripeContractBillingMode(subscription.metadata)) {
    await alertScheduledCancellation(subscription);
    return undefined;
  }
  const customerId = customerIdOf(subscription.customer);
  if (!customerId) return undefined;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (!isDeletedStripeCustomer(customer) && isStripeContractBillingMode(metadataOf(customer))) {
    await alertScheduledCancellation(
      subscription,
      resolveOrgId(subscription.metadata, metadataOf(customer)),
    );
  }
  return customer;
}

async function alertScheduledCancellation(
  subscription: Stripe.Subscription,
  orgId = resolveOrgId(subscription.metadata),
): Promise<void> {
  if (isApprovedContractStop(subscription)) {
    console.info('[stripe-webhook] Contract cancel_at is the approved stop', {
      subscriptionId: subscription.id,
      orgId,
    });
    return;
  }
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.CancelScheduled,
    eventType: 'customer.subscription.updated',
    orgId,
    customerId: customerIdOf(subscription.customer),
    subscriptionId: subscription.id,
    stripeStatus: subscription.status,
  });
}

async function alertPastDueSubscription(
  subscription: Stripe.Subscription,
  orgId: string | undefined,
): Promise<void> {
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.SubscriptionPastDue,
    eventType: 'customer.subscription.updated',
    orgId,
    customerId: customerIdOf(subscription.customer),
    subscriptionId: subscription.id,
    stripeStatus: subscription.status,
  });
}

/**
 * customer.deleted keeps the account when the billing row is manual or a
 * contract, or the customer itself is tagged as a contract.
 *
 * The row is read by org when the customer names one. Otherwise it is found
 * by stripeCustomerId, because that event may carry no org. Returns whether
 * the account was kept.
 */
export async function keepAccountOnCustomerDeleted(customer: Stripe.Customer): Promise<boolean> {
  const orgId = resolveOrgId(customer.metadata);
  const stored = orgId
    ? await getSubscription(orgId, {
        projectionExpression: GRACE_STATE_PROJECTION,
        consistentRead: true,
      })
    : await findSubscriptionByStripeCustomerId(customer.id);
  if (
    stored?.subscriptionStatus !== SubscriptionStatus.Manual &&
    !isStripeContractBillingMode(customer.metadata)
  ) {
    return false;
  }
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.CustomerDeleted,
    eventType: 'customer.deleted',
    orgId: orgId ?? stored?.orgId,
    customerId: customer.id,
  });
  return true;
}

/**
 * Whether the grace enforcer must leave this subscription in place.
 *
 * A contract tag alerts and stays. An invoiced subscription
 * (`collection_method=send_invoice`) and any manual row stay too, with or
 * without a card and with or without that tag. Neither is auto-canceled.
 */
export async function contractSubscriptionMustNotBeCanceled(
  subscription: Stripe.Subscription,
  orgId: string,
): Promise<boolean> {
  if (await isContractStripeSubscription(subscription)) {
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.CancelSkipped,
      eventType: 'grace-period-enforcer',
      orgId,
      customerId: customerIdOf(subscription.customer),
      subscriptionId: subscription.id,
      stripeStatus: subscription.status,
    });
    return true;
  }
  return invoicedOrManualAccount(subscription, orgId);
}

async function invoicedOrManualAccount(
  subscription: Stripe.Subscription,
  orgId: string,
): Promise<boolean> {
  if (subscription.collection_method === 'send_invoice') {
    console.info('[grace-period-enforcer] Not canceling an invoiced subscription', {
      orgId,
      subscriptionId: subscription.id,
    });
    return true;
  }
  const row = await getSubscription(orgId, {
    projectionExpression: 'subscriptionStatus',
    consistentRead: true,
  });
  if (row?.subscriptionStatus !== SubscriptionStatus.Manual) return false;
  console.info('[grace-period-enforcer] Not canceling a manual account', {
    orgId,
    subscriptionId: subscription.id,
  });
  return true;
}

async function isContractStripeSubscription(subscription: Stripe.Subscription): Promise<boolean> {
  if (isStripeContractBillingMode(subscription.metadata)) return true;
  const customerId = customerIdOf(subscription.customer);
  if (!customerId) return false;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (isDeletedStripeCustomer(customer)) return false;
  return isStripeContractBillingMode(customer.metadata);
}
