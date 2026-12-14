import type Stripe from 'stripe';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import {
  classifyContractInvoice,
  isContractBillingRow,
  isStripeContractBillingMode,
} from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { startDeletionFromStripe } from '../lib/deletion-from-stripe.ts';
import { emitDunningEscalation } from '../lib/stripe-webhook-metrics.ts';
import { getStripeClient } from '../lib/stripe-client.ts';
import { GRACE_STATE_PROJECTION, getSubscription } from '../lib/subscription-store.ts';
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
export function alertIfContractCancellation(input: {
  subscription: Stripe.Subscription;
  customer?: Stripe.Customer | Stripe.DeletedCustomer;
  customerId: string;
  orgId?: string;
  stored?: SubscriptionRecord;
}): boolean {
  const customerMetadata = metadataOf(input.customer);
  if (
    !isStripeContractBillingMode(input.subscription.metadata) &&
    !isStripeContractBillingMode(customerMetadata) &&
    !isContractBillingRow(input.stored)
  ) {
    return false;
  }
  alertContractBillingIssue({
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
    alertIfContractCancellation({
      subscription,
      customerId,
      orgId,
      stored,
    })
  ) {
    return;
  }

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
  return handleContractInvoice(invoice, async (classified) => {
    const attemptCount = invoice.attempt_count ?? 0;
    emitDunningEscalation({
      stage: attemptCount <= 1 ? 'entered' : 'retry',
      reason: invoice.last_finalization_error?.code ?? 'unknown',
      attemptCount: attemptCount,
    });
    if (!classified) return;
    alertContractBillingIssue({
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
    alertContractBillingIssue({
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

function metadataOf(
  customer: Stripe.Customer | Stripe.DeletedCustomer | undefined,
): Stripe.Metadata | null | undefined {
  if (!customer || isDeletedStripeCustomer(customer)) return undefined;
  return customer.metadata;
}
