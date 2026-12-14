import type Stripe from 'stripe';
import { SubscriptionStatus } from '@filone/shared';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import {
  classifyContractInvoice,
  isContractBillingRow,
  isSelfServeCardFailure,
  isStripeContractBillingMode,
} from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { startDeletionFromStripe } from '../lib/deletion-from-stripe.ts';
import { emitDunningEscalation } from '../lib/stripe-webhook-metrics.ts';
import { getStripeClient, isStripeResourceMissing } from '../lib/stripe-client.ts';
import {
  CONTRACT_MARK_PROJECTION,
  findSubscriptionByStripeCustomerId,
  GRACE_STATE_PROJECTION,
  getSubscription,
} from '../lib/subscription-store.ts';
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
 * or a contract row, does the same unless the customer still has another
 * active contract-tagged subscription. That other subscription is what makes
 * a leftover trial recognizable. The id stored on the row is not used.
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
  if (decision === 'canceled') {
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
  if (!accountLooksLikeContract(input)) return 'ignore';
  if (await customerKeepsAnotherContractSubscription(input.customerId, input.subscription.id)) {
    return 'keep';
  }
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
 * One page is enough: a customer has a handful of subscriptions. An active
 * one that carries the contract tag, other than the subscription that just
 * ended, means this deletion is a leftover trial.
 */
async function customerKeepsAnotherContractSubscription(
  customerId: string,
  endedSubscriptionId: string,
): Promise<boolean> {
  try {
    const page = await getStripeClient().subscriptions.list({
      customer: customerId,
      status: 'active',
      limit: 100,
    });
    return page.data.some(
      (subscription) =>
        subscription.id !== endedSubscriptionId &&
        isStripeContractBillingMode(subscription.metadata),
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

export async function handlePaymentFailed(invoice: Stripe.Invoice): Promise<void> {
  // After the lookups succeed, so a retry of a failed lookup does not count
  // the same card twice. Contract and send_invoice invoices are left out.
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
  if (selfServeCard && !contract) emitSelfServeCardFailure(invoice);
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
 * A contract subscription update does not write the row.
 *
 * past_due and unpaid raise an alert. A subscription set to cancel at period
 * end, or with cancel_at set, raises one too. Any other status is left as it
 * is, with a log line and no alert.
 */
export async function noteUnchangedContractSubscription(
  subscription: Stripe.Subscription,
): Promise<void> {
  if (isPastDueOrUnpaid(subscription.status)) {
    await alertPastDueSubscription(subscription, resolveOrgId(subscription.metadata));
    return;
  }
  if (isCancellationScheduled(subscription)) {
    await alertScheduledCancellation(subscription);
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
  // A leftover trial on a manual row is not the contract being canceled.
  if (scheduled && (await scheduledCancelIsTheContract(input.subscription))) {
    await alertScheduledCancellation(input.subscription, input.orgId);
  }
}

/**
 * The subscription set to cancel is the contract when it carries the tag, or
 * when it is the customer's active contract subscription. A trialing leftover
 * is neither, so a repeated cancel on that trial does not alert.
 */
async function scheduledCancelIsTheContract(subscription: Stripe.Subscription): Promise<boolean> {
  if (isStripeContractBillingMode(subscription.metadata)) return true;
  if (subscription.status !== 'active') return false;
  const customerId = customerIdOf(subscription.customer);
  if (!customerId) return false;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (!isStripeContractBillingMode(metadataOf(customer))) return false;
  return !(await customerKeepsAnotherContractSubscription(customerId, subscription.id));
}

function isCancellationScheduled(subscription: Stripe.Subscription): boolean {
  if (subscription.cancel_at_period_end === true) return true;
  return typeof subscription.cancel_at === 'number' && subscription.cancel_at > 0;
}

async function alertScheduledCancellation(
  subscription: Stripe.Subscription,
  orgId = resolveOrgId(subscription.metadata),
): Promise<void> {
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
 * (`collection_method=send_invoice`) and a manual row with no card stay too,
 * with or without that tag. Neither is auto-canceled.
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
  return invoicedOrManualWithoutCard(subscription, orgId);
}

async function invoicedOrManualWithoutCard(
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
    projectionExpression: 'subscriptionStatus, paymentMethodId',
    consistentRead: true,
  });
  if (row?.subscriptionStatus !== SubscriptionStatus.Manual || row.paymentMethodId) return false;
  console.info('[grace-period-enforcer] Not canceling a manual account with no card', {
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
