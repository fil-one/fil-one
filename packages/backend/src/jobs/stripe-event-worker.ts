// Processing for verified Stripe webhook events: the billing-table writes,
// Stripe lookups and per-region tenant status syncs each event type triggers.
//
// The webhook verifies Stripe's signature, drops events it has already
// received, and enqueues the rest (see lib/stripe-event-queue.ts); this worker
// consumes the queue one event per invocation. An error fails the delivery,
// and SQS retries it before parking it in the dead-letter queue. The handlers
// tolerate running twice (conditional writes, superseded checks, and a status
// sync that probes before it updates). Each handled event is recorded beside
// the webhook's mark, which is how a test knows the worker is done with it.

import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { SQSEvent } from 'aws-lambda';
import Stripe from 'stripe';
import { Resource } from 'sst';
import {
  PAID_GRACE_DAYS,
  SubscriptionStatus,
  TRIAL_GRACE_DAYS,
  mapStripeStatus,
} from '@filone/shared';
import { resolveOrgId } from '../lib/billing-org-lookup.ts';
import {
  isStripeContractBillingMode,
  subscriptionUpdateMustReadContractCustomer,
} from '../lib/contract-billing.ts';
import {
  alertIfContractCancellation,
  alertIfManualPastDueWriteRefused,
  finishDeletedCustomerSubscription,
  handleInvoiceOverdue,
  handlePaymentFailed,
  holdCustomerTaggedSubscriptionUpdate,
  holdUpdateWhenBillingRowCouldBeContract,
  isDeletedStripeCustomer,
  keepAccountOnCustomerDeleted,
  noteUnchangedContractSubscription,
} from './contract-stripe-events.ts';
import {
  alertPastDueReplacementSubscription,
  unconvertedPastDueCanRecover,
} from './contract-account-guard.ts';
import { startDeletionFromStripe } from '../lib/deletion-from-stripe.ts';
import {
  assertTenantSyncSucceeded,
  syncTenantStatusInProvisionedNetworks,
} from '../lib/region-helpers.ts';
import { subscriptionSuperseded } from '../lib/billing-identity.ts';
import { cardSetupStripe, completeContractCardSetup } from '../lib/contract-card-setup.ts';
import { getDynamoClient } from '../lib/ddb-client.ts';
import {
  conversionHoldInvoker,
  maybeHoldConversionInvoice,
} from '../lib/contract-conversion-invoice-hold.ts';
import { getStripeClient } from '../lib/stripe-client.ts';
import {
  GRACE_STATE_PROJECTION,
  NOT_BILLED_MANUALLY,
  getSubscription,
  updateSubscriptionByUser,
} from '../lib/subscription-store.ts';
import type { SubscriptionRecord } from '../lib/dynamo-records.ts';
import {
  emitBillingRowMissing,
  emitDunningEscalation,
  emitInvoiceFinalizationFailed,
  emitInvoiceFinalized,
  emitInvoicePaid,
} from '../lib/stripe-webhook-metrics.ts';

export async function handler(event: SQSEvent): Promise<void> {
  // One message per invocation (batch size 1), so an error escaping this
  // handler returns exactly the failed event to the queue.
  for (const record of event.Records) {
    const stripeEvent = JSON.parse(record.body) as Stripe.Event;
    await processStripeEvent(stripeEvent);
    await recordEventHandled(stripeEvent);
  }
}

// A sibling of the webhook's WEBHOOK#<id>/EVENT mark rather than a stamp on it:
// the webhook writes the mark after the enqueue, so a fast worker can finish
// first, and the mark's put would erase a stamp. A failed write is logged, not
// thrown: the billing work is done, and a retry would only run it again.
async function recordEventHandled(stripeEvent: Stripe.Event): Promise<void> {
  try {
    await getDynamoClient().send(
      new PutItemCommand({
        TableName: Resource.BillingTable.name,
        Item: marshall({
          pk: `WEBHOOK#${stripeEvent.id}`,
          sk: 'HANDLED',
          eventType: stripeEvent.type,
          handledAt: new Date().toISOString(),
          ttl: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days, as the mark
        }),
      }),
    );
  } catch (err) {
    console.error('[stripe-webhook] Failed to record event handled:', stripeEvent.id, err);
  }
}

async function processStripeEvent(stripeEvent: Stripe.Event): Promise<void> {
  switch (stripeEvent.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const subscription = stripeEvent.data.object as Stripe.Subscription;
      await handleSubscriptionUpdate(subscription);
      // The row is written from the subscription Stripe holds now, but the
      // event records the transition Stripe made, even when it arrives after
      // later ones. Emitted once the delivery can no longer fail, so a retried
      // event counts once.
      if (
        stripeEvent.data.previous_attributes?.status === 'past_due' &&
        subscription.status === 'active'
      ) {
        emitDunningEscalation({ stage: 'recovered', reason: 'past_due', attemptCount: 0 });
      }
      return;
    }
    case 'customer.subscription.deleted': {
      const subscription = stripeEvent.data.object as Stripe.Subscription;
      await handleSubscriptionDeleted(subscription);
      return;
    }
    case 'customer.updated': {
      const customer = stripeEvent.data.object as Stripe.Customer;
      await handleCustomerUpdated(customer);
      return;
    }
    case 'customer.deleted': {
      const customer = stripeEvent.data.object as Stripe.Customer;
      await handleCustomerDeleted(customer);
      return;
    }
    case 'customer.subscription.trial_will_end': {
      const subscription = stripeEvent.data.object as Stripe.Subscription;
      console.log('[stripe-webhook] Trial ending soon for customer:', subscription.customer);
      return;
    }
    case 'checkout.session.completed': {
      const session = stripeEvent.data.object as Stripe.Checkout.Session;
      await completeContractCardSetup({
        // The event object is the Checkout session. The helper reads its id,
        // mode, customer, setup intent, and metadata.
        session,
        now: new Date(),
        dynamo: getDynamoClient(),
        billingTableName: Resource.BillingTable.name,
        stripe: cardSetupStripe(getStripeClient()),
      });
      return;
    }
    case 'invoice.created': {
      const invoice = stripeEvent.data.object as Stripe.Invoice;
      const hold = conversionHoldInvoker(process.env.CONTRACT_CONVERSION_FUNCTION_NAME);
      await maybeHoldConversionInvoice(invoice, {
        ...hold,
        retrieveSubscription: (id) => getStripeClient().subscriptions.retrieve(id),
      });
      return;
    }
    case 'invoice.payment_succeeded': {
      const invoice = stripeEvent.data.object as Stripe.Invoice;
      handlePaymentSucceeded(invoice);
      return;
    }
    case 'invoice.payment_failed': {
      const invoice = stripeEvent.data.object as Stripe.Invoice;
      await handlePaymentFailed(invoice, stripeEvent.id);
      return;
    }
    case 'invoice.overdue': {
      const invoice = stripeEvent.data.object as Stripe.Invoice;
      await handleInvoiceOverdue(invoice);
      return;
    }
    case 'invoice.finalized': {
      emitInvoiceFinalized();
      return;
    }
    case 'invoice.finalization_failed': {
      const invoice = stripeEvent.data.object as Stripe.Invoice;
      emitInvoiceFinalizationFailed(invoice.last_finalization_error?.code ?? 'unknown');
      return;
    }
    default:
      console.log('[stripe-webhook] Unhandled event type:', stripeEvent.type);
  }
}

function getCustomerIdString(customer: string | Stripe.Customer | Stripe.DeletedCustomer): string {
  return typeof customer === 'string' ? customer : customer.id;
}

/**
 * Webhook writers upsert billing records, and a record created here without an
 * orgId is invisible to every lifecycle job (usage reporting, drift checking,
 * grace enforcement all skip records lacking one). Backfill it from Stripe
 * metadata whenever it is in hand — if_not_exists so a known-good stored value
 * is never clobbered. Returns the SET clause fragment and its value, empty when
 * the metadata carries no orgId.
 */
function orgIdBackfill(orgId: string | undefined): {
  clause: string;
  values: Record<string, { S: string }>;
} {
  if (!orgId) return { clause: '', values: {} };
  return {
    clause: ', orgId = if_not_exists(orgId, :orgId)',
    values: { ':orgId': { S: orgId } },
  };
}

async function handleCustomerUpdated(customer: Stripe.Customer): Promise<void> {
  const userId = customer.metadata?.userId;
  if (!userId) {
    throw new Error(`[stripe-webhook] No userId in metadata for customer: ${customer.id}`);
  }

  const defaultPm = customer.invoice_settings?.default_payment_method;
  if (!defaultPm) {
    console.info('[stripe-webhook] customer.updated without default_payment_method; skipping', {
      customerId: customer.id,
      userId,
    });
    return;
  }

  const orgId = resolveOrgId(customer.metadata);
  if (!orgId) {
    // Not a throw. The rows with no `orgId` were enumerated and dispositioned
    // by name before the re-key (docs/BillingRekeyRunbook.md), so no retry
    // converges on an answer — a throw would spend every delivery and park the
    // event in the DLQ over a card that no row can record.
    console.error('[stripe-webhook] customer.updated resolves to no org; payment method dropped', {
      customerId: customer.id,
      userId,
    });
    return;
  }

  const stripe = getStripeClient();
  const pm =
    typeof defaultPm === 'string' ? await stripe.paymentMethods.retrieve(defaultPm) : defaultPm;
  await updatePaymentMethod({ userId, orgId }, pm);
}

async function updatePaymentMethod(
  owner: { userId: string; orgId: string },
  pm: Stripe.PaymentMethod,
): Promise<void> {
  // A missing row is swallowed here rather than failing the delivery. The store
  // refuses to create one, and every other writer treats that refusal as an
  // error — but this one carries a card's last four digits and expiry, and a
  // throw buys retries and a DLQ entry to redeliver them.
  // Post-verify the state is near-impossible; the metric is how anyone would
  // learn it happened at all.
  const { written } = await updateSubscriptionByUser(owner, {
    UpdateExpression:
      'SET paymentMethodId = :pmId, paymentMethodLast4 = :last4, paymentMethodBrand = :brand, paymentMethodExpMonth = :expMonth, paymentMethodExpYear = :expYear, updatedAt = :now',
    ExpressionAttributeValues: {
      ':pmId': { S: pm.id },
      ':last4': { S: pm.card?.last4 ?? '' },
      ':brand': { S: pm.card?.brand ?? '' },
      ':expMonth': { N: String(pm.card?.exp_month ?? 0) },
      ':expYear': { N: String(pm.card?.exp_year ?? 0) },
      ':now': { S: new Date().toISOString() },
    },
    tolerateMissingRow: true,
    guardAgainstScrub: { caller: 'customer.updated' },
  });

  if (!written) {
    emitBillingRowMissing('customer.updated');
    console.error('[stripe-webhook] No billing row to record the payment method on', {
      userId: owner.userId,
      orgId: owner.orgId,
    });
  }
}

async function handleCustomerDeleted(customer: Stripe.Customer): Promise<void> {
  // The customer.deleted payload carries the full pre-deletion Customer, including metadata.
  // We do NOT retrieve from Stripe — the customer no longer exists there.
  // A contract or manual row is an alert, not account teardown.
  if (await keepAccountOnCustomerDeleted(customer)) return;
  const userId = customer.metadata?.userId;
  if (!userId) {
    console.error('[stripe-webhook] customer.deleted has no metadata.userId; cannot resolve it', {
      customerId: customer.id,
    });
    return;
  }

  // Deleting the customer in Stripe is an admin action against trial abuse, and
  // terminating the account is its intended meaning — so this starts the full
  // teardown rather than just disabling tenants. metadata.orgId is written at
  // customer creation; a customer without one is logged and skipped.
  await startDeletionFromStripe({
    userId,
    customerId: customer.id,
    orgId: customer.metadata?.orgId,
    caller: 'customer.deleted',
  });

  emitDunningEscalation({ stage: 'canceled', reason: 'customer_deleted', attemptCount: 0 });
}

async function handleSubscriptionUpdate(eventSubscription: Stripe.Subscription): Promise<void> {
  // Events can reach this worker in a different order than Stripe generated
  // them. Stripe does not guarantee delivery order (https://docs.stripe.com/webhooks,
  // "Event ordering"), and two webhook invocations running at once can queue
  // their events either way round. The event's copy of the subscription can
  // therefore be older than what the row already holds. Upgrade sends a
  // `trialing` update and an `active` one milliseconds apart; writing the
  // `trialing` one last puts a paying org back on its trial. The row takes the
  // subscription as Stripe holds it now, which a late event cannot make stale.
  const stripe = getStripeClient();
  const subscription = await stripe.subscriptions.retrieve(eventSubscription.id);
  const customerId = getCustomerIdString(subscription.customer);

  // A contract stays on its manual row. Writing the Stripe status here would
  // move it to past_due or canceled, and the access guard would lock it.
  // past_due and unpaid alert instead of writing. A past_due row that was
  // never converted is the exception: an active subscription means they paid,
  // and the row has to leave past_due or the account stays read-only.
  if (
    isStripeContractBillingMode(subscription.metadata) &&
    !(await unconvertedPastDueCanRecover(subscription))
  ) {
    // A different active subscription does not recover this row. Sales still
    // has to hear which two ids are involved.
    await alertPastDueReplacementSubscription(subscription);
    await noteUnchangedContractSubscription(subscription);
    return;
  }

  // The cancellation is customer.subscription.deleted's to write. Writing
  // `canceled` here would drop canceledAt, and that event would then size a
  // paying org's grace period as a trial's.
  if (subscription.status === 'canceled') {
    console.info('[stripe-webhook] Subscription already canceled; leaving it to the deletion', {
      subscriptionId: subscription.id,
      customerId,
    });
    return;
  }
  const mappedStatus = mapStripeStatus(subscription.status);

  if (mappedStatus === null) {
    console.warn('[stripe-webhook] Unmappable Stripe status, skipping update', {
      stripeStatus: subscription.status,
      subscriptionId: subscription.id,
      customerId,
    });
    return;
  }

  // Find billing record by Stripe customer ID — we need to scan or use a GSI.
  // For MVP, use metadata.userId set during customer creation.
  // Empty-string metadata reads the same as absent, here and in resolveOrgId.
  const eventUserId = subscription.metadata?.userId || undefined;
  const eventOrgId = resolveOrgId(subscription.metadata);

  // The subscription already names the org the row is keyed by. A manual row,
  // a trialing update, and a self-serve row whose update would reduce access
  // read the customer before writing. An active update with no cancel date
  // does not: that is how a past-due row recovers when the invoice is paid.
  if (eventUserId && eventOrgId) {
    if (await holdUpdateWhenBillingRowCouldBeContract(subscription, eventOrgId)) return;
    await updateBillingRecord({
      userId: eventUserId,
      subscription,
      mappedStatus,
      orgId: eventOrgId,
    });
    return;
  }

  // The subscription does not name the org, so the customer has to be read
  // for the write. An update that would reduce access applies a customer-only
  // contract tag first, and a failed read retries instead of writing.
  // Writing with no org resolves nothing and throws MissingOrgIdError, which
  // no retry can fix.
  const held = subscriptionUpdateMustReadContractCustomer(subscription)
    ? await holdCustomerTaggedSubscriptionUpdate(subscription)
    : { held: false as const, customer: undefined };
  if (held.held) return;
  const customer = held.customer ?? (await stripe.customers.retrieve(customerId));
  if ('deleted' in customer && customer.deleted) {
    console.warn('[stripe-webhook] Customer deleted, skipping subscription update', {
      customerId,
      subscriptionId: subscription.id,
    });
    return;
  }
  const userId = eventUserId ?? customer.metadata?.userId;
  if (!userId) {
    console.warn('[stripe-webhook] No userId in metadata for customer:', customerId);
    return;
  }
  await updateBillingRecord({
    userId,
    subscription,
    mappedStatus,
    orgId: resolveOrgId(subscription.metadata, customer.metadata),
  });
}

interface UpdateBillingRecordParams {
  userId: string;
  subscription: Stripe.Subscription;
  mappedStatus: SubscriptionStatus;
  orgId: string | undefined;
}

async function updateBillingRecord({
  userId,
  subscription,
  mappedStatus,
  orgId,
}: UpdateBillingRecordParams): Promise<void> {
  const backfill = orgIdBackfill(orgId);
  // Stripe's trial runs on through our grace period (create-billing-trial), so
  // ours ends that much earlier. Follows a trial extended in Stripe.
  const trialEndsAt =
    mappedStatus === SubscriptionStatus.Trialing && subscription.trial_end
      ? new Date((subscription.trial_end - TRIAL_GRACE_DAYS * 24 * 60 * 60) * 1000).toISOString()
      : undefined;
  const { refused } = await updateSubscriptionByUser(
    { userId, orgId },
    {
      UpdateExpression: `SET subscriptionId = :subId, subscriptionStatus = :status, currentPeriodEnd = :periodEnd, currentPeriodStart = :periodStart, updatedAt = :now${trialEndsAt ? ', trialEndsAt = :trialEndsAt' : ''}${backfill.clause} REMOVE gracePeriodEndsAt, canceledAt`,
      ExpressionAttributeValues: {
        ...(trialEndsAt ? { ':trialEndsAt': { S: trialEndsAt } } : {}),
        ':subId': { S: subscription.id },
        ':status': { S: mappedStatus },
        ':periodEnd': {
          S: new Date((subscription.items.data[0]?.current_period_end ?? 0) * 1000).toISOString(),
        },
        ':periodStart': {
          S: new Date((subscription.items.data[0]?.current_period_start ?? 0) * 1000).toISOString(),
        },
        ':now': { S: new Date().toISOString() },
        ...backfill.values,
        ...NOT_BILLED_MANUALLY.values,
      },
      // A late event for the subscription Stripe ended may not revive the row;
      // an event for a new subscription id, after reactivation, still writes.
      ConditionExpression: `(attribute_not_exists(canceledAt) OR subscriptionId <> :subId) AND (${NOT_BILLED_MANUALLY.condition})`,
      guardAgainstScrub: { caller: 'subscription.updated' },
    },
  );
  await alertIfManualPastDueWriteRefused({
    refused: refused === true,
    subscription,
    orgId,
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;

// The grace period a cancellation starts, sized by the row's status: a trial
// gets 7 days, a paying org 30. A row with canceledAt keeps its dates, since an
// earlier delivery of this event already set them. Null when the row's grace
// period has already ended: the enforcer cancels the subscription when it does,
// and the deletion that follows must not start another.
function getGraceWindow(
  subscription: Stripe.Subscription,
  stored: SubscriptionRecord | undefined,
  now: Date,
): { canceledAt: string; gracePeriodEndsAt: string } | null {
  // The enforcer leaves the deadline on the row it cancels; a webhook that
  // writes `canceled` removes it.
  if (stored?.subscriptionStatus === SubscriptionStatus.Canceled && stored.gracePeriodEndsAt) {
    return null;
  }
  if (stored?.canceledAt && stored.gracePeriodEndsAt) {
    return { canceledAt: stored.canceledAt, gracePeriodEndsAt: stored.gracePeriodEndsAt };
  }

  // Dated from when Stripe ended the subscription, so a redelivered event
  // writes the same deadline. Stripe sets ended_at on a deleted subscription;
  // the clock covers one that arrives without it.
  const canceledAt = subscription.ended_at ? new Date(subscription.ended_at * 1000) : now;

  // A `canceled` row left here has no deadline, and nothing on it says the org
  // was paying, so it gets a trial's grace.
  const wasTrialing =
    stored?.subscriptionStatus === SubscriptionStatus.Trialing ||
    stored?.subscriptionStatus === SubscriptionStatus.GracePeriod ||
    stored?.subscriptionStatus === SubscriptionStatus.Canceled;
  const graceDays = wasTrialing ? TRIAL_GRACE_DAYS : PAID_GRACE_DAYS;
  const graceFromCancel = canceledAt.getTime() + graceDays * DAY_MS;

  // A trial canceled before it ends gets its 7 days from the cancel.
  const trialGraceEnd = getTrialGraceEnd(stored);
  const gracePeriodEnd =
    trialGraceEnd === undefined ? graceFromCancel : Math.min(trialGraceEnd, graceFromCancel);
  return {
    canceledAt: canceledAt.toISOString(),
    gracePeriodEndsAt: new Date(gracePeriodEnd).toISOString(),
  };
}

/**
 * When a trial row's grace period ends: 7 days after the trial, the deadline the
 * row already carries if the console moved it into grace. Stripe's trial runs
 * until then, so a trial left without a card is deleted at the deadline rather
 * than starting another grace period. The row may still read `trialing` if
 * nobody used the console since. Undefined for a row that is not a trial's.
 */
function getTrialGraceEnd(stored: SubscriptionRecord | undefined): number | undefined {
  if (
    stored?.subscriptionStatus !== SubscriptionStatus.Trialing &&
    stored?.subscriptionStatus !== SubscriptionStatus.GracePeriod
  ) {
    return undefined;
  }
  if (stored.gracePeriodEndsAt) return new Date(stored.gracePeriodEndsAt).getTime();
  if (stored.trialEndsAt) return new Date(stored.trialEndsAt).getTime() + TRIAL_GRACE_DAYS * DAY_MS;
  return undefined;
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription): Promise<void> {
  const stripe = getStripeClient();
  const customerId = getCustomerIdString(subscription.customer);
  const customer = await stripe.customers.retrieve(customerId);
  // The customer is gone, so there is no grace period to grant. A contract is
  // alerted and left in place. Anything else is torn down the way
  // customer.deleted does, which covers the case where that event was never
  // delivered.
  if (isDeletedStripeCustomer(customer)) {
    await finishDeletedCustomerSubscription(subscription, customerId);
    return;
  }

  const userId = customer.metadata?.userId;
  if (!userId) {
    await alertIfContractCancellation({
      subscription,
      customer,
      customerId,
      orgId: resolveOrgId(subscription.metadata, customer.metadata),
    });
    return;
  }

  // Resolved once: the same org id keys the write below and the tenant
  // write-lock after it. Read before the superseded check so a contract tag
  // on this subscription still alerts when the row names another id.
  const orgId = resolveOrgId(subscription.metadata, customer.metadata);
  const stored = orgId
    ? await getSubscription(orgId, {
        projectionExpression: GRACE_STATE_PROJECTION,
        consistentRead: true,
      })
    : undefined;
  if (await alertIfContractCancellation({ subscription, customer, customerId, orgId, stored }))
    return;
  if (
    await subscriptionSuperseded({
      source: 'customer.subscription.deleted',
      userId,
      orgId,
      subscriptionId: subscription.id,
    })
  ) {
    return;
  }
  if (stored?.subscriptionStatus === SubscriptionStatus.Manual) {
    console.warn('[stripe-webhook] Skipping a cancellation for an org billed manually', {
      userId,
      orgId,
      subscriptionId: subscription.id,
    });
    return;
  }

  const now = new Date();
  const graceWindow = getGraceWindow(subscription, stored, now);
  if (!graceWindow) {
    console.log('[stripe-webhook] Grace period already ended, row stays canceled', {
      userId,
      orgId,
      subscriptionId: subscription.id,
    });
    return;
  }
  const { canceledAt, gracePeriodEndsAt } = graceWindow;

  const backfill = orgIdBackfill(orgId);
  const { refused } = await updateSubscriptionByUser(
    { userId, orgId },
    {
      // A row that names no subscription gets this one's id, so the guard in
      // updateBillingRecord can refuse a late created/updated event for it.
      // Without the id, `subscriptionId <> :subId` holds and that event would
      // put the row back to trialing or active.
      UpdateExpression: `SET subscriptionStatus = :status, subscriptionId = if_not_exists(subscriptionId, :subId), canceledAt = :canceledAt, gracePeriodEndsAt = :grace, updatedAt = :now${backfill.clause}`,
      ExpressionAttributeValues: {
        ':status': { S: SubscriptionStatus.GracePeriod },
        ':subId': { S: subscription.id },
        ':canceledAt': { S: canceledAt },
        ':now': { S: now.toISOString() },
        ':grace': { S: gracePeriodEndsAt },
        ...backfill.values,
        ...NOT_BILLED_MANUALLY.values,
      },
      // The status read above can be stale: ops may have moved the org to
      // manual billing since.
      ConditionExpression: NOT_BILLED_MANUALLY.condition,
      guardAgainstScrub: { caller: 'subscription.deleted' },
    },
  );
  // A row that refused the grace period is not in one, so nothing is locked.
  if (refused) return;

  // Write-lock the tenant on every orchestrator during grace period. A failure
  // fails the delivery, so SQS retries the event and parks it in the DLQ once
  // retries are spent; the daily grace-period-enforcer cron also attempts
  // WRITE_LOCK for active grace periods missing it. The sync never downgrades a
  // tenant that is already disabled.
  if (orgId) {
    assertTenantSyncSucceeded(await syncTenantStatusInProvisionedNetworks(orgId, 'write-locked'));
    console.log('[stripe-webhook] Tenant write-locked', { userId, orgId });
  }

  // Emitted once the delivery can no longer fail, so a retried event counts once.
  const latestInvoice = subscription.latest_invoice;
  const attemptCount =
    latestInvoice && typeof latestInvoice !== 'string' ? latestInvoice.attempt_count : undefined;
  emitDunningEscalation({
    stage: 'canceled',
    reason: subscription.cancellation_details?.reason ?? 'unknown',
    attemptCount: attemptCount ?? 0,
  });
}

// Invoice events only report metrics. Stripe bills a metered subscription's
// last period after it ends the subscription, so an invoice says nothing about
// whether a subscription is live; the row's status follows the
// customer.subscription.* events.
function handlePaymentSucceeded(invoice: Stripe.Invoice): void {
  if (!invoice.customer) return;
  emitInvoicePaid();
}
