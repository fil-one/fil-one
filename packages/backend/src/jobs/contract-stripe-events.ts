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
import { getStripeClient } from '../lib/stripe-client.ts';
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
 * A contract cancellation is an alert. The account is not locked and not
 * torn down. Returns whether this cancellation was a contract's.
 */
export async function alertIfContractCancellation(input: {
  subscription: Stripe.Subscription;
  customer?: Stripe.Customer | Stripe.DeletedCustomer;
  customerId: string;
  orgId?: string;
  stored?: SubscriptionRecord;
}): Promise<boolean> {
  const customerMetadata = metadataOf(input.customer);
  if (
    !isStripeContractBillingMode(input.subscription.metadata) &&
    !isStripeContractBillingMode(customerMetadata) &&
    !isContractBillingRow(input.stored)
  ) {
    return false;
  }
  // The row already names a different subscription. This event is a leftover
  // trial, not the contract ending.
  if (input.stored?.subscriptionId && input.stored.subscriptionId !== input.subscription.id) {
    return false;
  }
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.SubscriptionCanceled,
    eventType: 'customer.subscription.deleted',
    orgId: input.orgId,
    customerId: input.customerId,
    subscriptionId: input.subscription.id,
  });
  return true;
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

export function handlePaymentFailed(invoice: Stripe.Invoice): Promise<void> {
  // Before any Stripe or Dynamo lookup, so a failed lookup cannot drop the
  // self-serve card metric. Contract and send_invoice invoices are left out.
  if (isSelfServeCardFailure(invoice)) emitSelfServeCardFailure(invoice);
  return handleContractInvoice(invoice, async (classified) => {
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
  if (scheduled) await alertScheduledCancellation(input.subscription, input.orgId);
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
 * Whether this subscription must not be canceled, because it or its customer
 * is tagged billing_mode=contract. Alerts and returns true when it must stay.
 */
export async function contractSubscriptionMustNotBeCanceled(
  subscription: Stripe.Subscription,
  orgId: string,
): Promise<boolean> {
  if (!(await isContractStripeSubscription(subscription))) return false;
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

async function isContractStripeSubscription(subscription: Stripe.Subscription): Promise<boolean> {
  if (isStripeContractBillingMode(subscription.metadata)) return true;
  const customerId = customerIdOf(subscription.customer);
  if (!customerId) return false;
  const customer = await getStripeClient().customers.retrieve(customerId);
  if (isDeletedStripeCustomer(customer)) return false;
  return isStripeContractBillingMode(customer.metadata);
}
