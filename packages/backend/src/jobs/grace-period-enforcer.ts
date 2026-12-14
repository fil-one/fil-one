import type Stripe from 'stripe';
import { SubscriptionStatus, TRIAL_GRACE_DAYS } from '@filone/shared';
import { emitGraceExpiredWithLiveSubscription } from '../lib/grace-period-metrics.ts';
import { isOrgDeletedOrDeleting } from '../lib/org-profile.ts';
import {
  assertTenantSyncSucceeded,
  syncTenantStatusInProvisionedNetworks,
} from '../lib/region-helpers.ts';
import { getStripeClient, isStripeResourceMissing } from '../lib/stripe-client.ts';
import { stripeCustomerIdOf } from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import { keepAccountWhenSubscriptionMissing } from './contract-account-guard.ts';
import { contractSubscriptionMustNotBeCanceled } from './contract-stripe-events.ts';
import {
  getSubscription,
  isConditionalCheckFailure,
  scanSubscriptions,
  updateSubscriptionByUser,
} from '../lib/subscription-store.ts';

type Action = 'cancel' | 'write_lock' | 'start_grace';

interface Candidate {
  pk: string;
  userId?: string;
  orgId: string;
  subscriptionId?: string;
  /** The customer the billing row names. Absent when the row has not stored one. */
  stripeCustomerId?: string;
  subscriptionStatus: string;
  gracePeriodEndsAt?: string;
  action: Action;
}

/**
 * Statuses of a subscription that is not billing yet that Stripe has not ended.
 * A trial is left out: Stripe cancels it at its trial end when it has no card,
 * and a cancel from here could land after a card added at the deadline.
 */
const CANCELABLE_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'paused',
  'past_due',
  'unpaid',
  'incomplete',
]);

/**
 * Whether Stripe still treats the customer as entitled, whatever the row says.
 * A trial is, unless it ends by the grace deadline: a trial's Stripe trial runs
 * through the grace period that follows the row's own, and Stripe ends it then.
 */
function isStillBilling(subscription: Stripe.Subscription, gracePeriodEndsAt: string): boolean {
  if (subscription.status === 'active') return true;
  if (subscription.status !== 'trialing') return false;
  return (subscription.trial_end ?? 0) * 1000 > new Date(gracePeriodEndsAt).getTime();
}

type CandidateOutcome = 'canceled' | 'write_locked' | 'skipped';

export async function handler(): Promise<void> {
  const now = new Date();

  console.log('[grace-period-enforcer] Starting enforcement run', {
    timestamp: now.toISOString(),
  });

  const candidates = await scanGracePeriodCandidates(now.getTime());

  console.log('[grace-period-enforcer] Found candidates', { count: candidates.length });

  if (candidates.length === 0) return;

  let canceled = 0;
  let writeLocked = 0;
  let skipped = 0;
  let failed = 0;

  for (const candidate of candidates) {
    try {
      // Cancelling and disabling is teardown's job now, and would race it.
      if (await isOrgDeletedOrDeleting(candidate.orgId)) {
        skipped++;
        continue;
      }

      const outcome = await processCandidate(candidate, now);
      if (outcome === 'canceled') canceled++;
      else if (outcome === 'write_locked') writeLocked++;
      else skipped++;
    } catch (error) {
      failed++;
      console.error('[grace-period-enforcer] Failed to process record', {
        userId: candidate.userId,
        orgId: candidate.orgId,
        action: candidate.action,
        error,
      });
    }
  }

  console.log('[grace-period-enforcer] Complete', {
    candidates: candidates.length,
    canceled,
    writeLocked,
    skipped,
    failed,
  });
}

async function processCandidate(candidate: Candidate, now: Date): Promise<CandidateOutcome> {
  if (candidate.action === 'cancel') return cancelSubscriptionAndDisableTenant(candidate, now);
  if (candidate.action === 'start_grace') return startTrialGrace(candidate, now);

  return ensureTenantWriteLocked(candidate);
}

/**
 * Scan for grace_period records, and trialing records whose trial has ended,
 * one candidate per org. The console moves an expired trial into grace on the
 * org's next request; an org that only uses its S3 keys never makes one, and
 * Stripe's trial runs on to the grace deadline, so this is what locks it.
 */
async function scanGracePeriodCandidates(nowMs: number): Promise<Candidate[]> {
  return scanSubscriptions<Candidate>({
    job: 'grace-period-enforcer',
    filterExpression:
      'sk = :sk AND (subscriptionStatus = :gracePeriod OR (subscriptionStatus = :trialing AND trialEndsAt < :now))',
    expressionAttributeValues: {
      ':sk': { S: 'SUBSCRIPTION' },
      ':gracePeriod': { S: SubscriptionStatus.GracePeriod },
      ':trialing': { S: SubscriptionStatus.Trialing },
      ':now': { S: new Date(nowMs).toISOString() },
    },
    select: (record, owner) => {
      const subscriptionStatus = record.subscriptionStatus as string;
      // A manual row, including a contract, is never auto-canceled and never
      // write-locked. The scan filter already leaves these statuses out.
      if (subscriptionStatus === SubscriptionStatus.Manual) return undefined;
      const stripeCustomerId =
        typeof record.stripeCustomerId === 'string' ? record.stripeCustomerId : undefined;
      if (subscriptionStatus === SubscriptionStatus.Trialing) {
        const trialEndsAt = record.trialEndsAt as string | undefined;
        if (!trialEndsAt || new Date(trialEndsAt).getTime() >= nowMs) return undefined;
        return {
          ...owner,
          stripeCustomerId,
          subscriptionStatus,
          gracePeriodEndsAt: new Date(
            new Date(trialEndsAt).getTime() + TRIAL_GRACE_DAYS * 24 * 60 * 60 * 1000,
          ).toISOString(),
          action: 'start_grace',
        };
      }
      const gracePeriodEndsAt = record.gracePeriodEndsAt as string | undefined;
      return {
        ...owner,
        stripeCustomerId,
        subscriptionStatus,
        gracePeriodEndsAt,
        // Grace period expired → cancel + DISABLE. Still active → ensure WRITE_LOCKED.
        action:
          gracePeriodEndsAt && new Date(gracePeriodEndsAt).getTime() < nowMs
            ? 'cancel'
            : 'write_lock',
      };
    },
  });
}

// Grace period expired — disable the tenant on every orchestrator it exists on,
// cancel the Stripe subscription and mark the row canceled. The disable is a
// probe-first sync: regions that are already disabled are skipped, so a
// partially disabled tenant converges on retry. A failed region or Stripe call
// throws before the row write, keeping the record in grace_period so the next
// run retries. An org with no provisioned networks still transitions out of
// grace (empty outcomes, cancel proceeds).
async function cancelSubscriptionAndDisableTenant(
  candidate: Candidate,
  now: Date,
): Promise<CandidateOutcome> {
  const resolved = await resolveAccountSubscription(candidate);
  if (resolved.kind === 'wrong_customer') {
    await alertForeignSubscription(resolved.subscription, candidate, resolved.customerId);
    return 'skipped';
  }
  const subscription = resolved.kind === 'present' ? resolved.subscription : undefined;

  // The id on the row is gone. A manual row and a contract customer stay.
  // A self-serve grace period whose own subscription is gone still ends.
  // A subscription that belongs to someone else never reaches this branch.
  if (
    !subscription &&
    (await keepAccountWhenSubscriptionMissing({
      orgId: candidate.orgId,
      stripeCustomerId: candidate.stripeCustomerId,
    }))
  ) {
    return 'skipped';
  }

  // A contract, an invoiced subscription, or a manual row stays,
  // even when this row is still grace_period. Canceling it here would end the
  // subscription the emailed invoice is paying.
  if (
    subscription &&
    (await contractSubscriptionMustNotBeCanceled(subscription, candidate.orgId))
  ) {
    return 'skipped';
  }

  // The row is behind Stripe: a subscription that still bills means the
  // customer is paying, and disabling them is not this job's call.
  // The scan picks the cancel action only for a row whose deadline has passed.
  const gracePeriodEndsAt = candidate.gracePeriodEndsAt!;
  if (subscription && isStillBilling(subscription, gracePeriodEndsAt)) {
    return skipLiveSubscription(candidate, subscription);
  }

  assertTenantSyncSucceeded(
    await syncTenantStatusInProvisionedNetworks(candidate.orgId, 'disabled'),
  );

  // Nothing is billed at a cancel that ends a grace period: an unpaid
  // subscription's open invoices stay open.
  if (subscription && CANCELABLE_STATUSES.has(subscription.status)) {
    // Looked up again: a reactivation can land while the tenant is disabled,
    // and may have re-enabled it before this run's disable reached it.
    const current = await retrieveIfExists(subscription.id);
    if (current && isStillBilling(current, gracePeriodEndsAt)) {
      assertTenantSyncSucceeded(
        await syncTenantStatusInProvisionedNetworks(candidate.orgId, 'active'),
      );
      return skipLiveSubscription(candidate, current);
    }
    await getStripeClient().subscriptions.cancel(subscription.id, {
      invoice_now: false,
      prorate: false,
    });
  }

  // Transition DynamoDB status to canceled, only while the row is still in
  // grace: a reactivation since the scan has moved it on.
  await updateSubscriptionByUser(candidate, {
    UpdateExpression: 'SET subscriptionStatus = :status, updatedAt = :now',
    ExpressionAttributeValues: {
      ':status': { S: SubscriptionStatus.Canceled },
      ':now': { S: now.toISOString() },
      ':gracePeriod': { S: SubscriptionStatus.GracePeriod },
    },
    ConditionExpression: 'subscriptionStatus = :gracePeriod',
  });

  console.log('[grace-period-enforcer] Canceled + disabled', {
    userId: candidate.userId,
    orgId: candidate.orgId,
    previousStatus: candidate.subscriptionStatus,
    subscriptionId: candidate.subscriptionId,
  });
  return 'canceled';
}

function skipLiveSubscription(
  candidate: Candidate,
  subscription: Stripe.Subscription,
): CandidateOutcome {
  console.error(
    '[grace-period-enforcer] Grace expired but Stripe still bills the subscription, skipping',
    {
      userId: candidate.userId,
      orgId: candidate.orgId,
      subscriptionId: subscription.id,
      status: subscription.status,
    },
  );
  emitGraceExpiredWithLiveSubscription(subscription.status);
  return 'skipped';
}

/**
 * The subscription this billing row may cancel or follow.
 *
 * A subscription whose customer is not the one on the row is not treated as
 * missing: missing is what ends a self-serve grace period. The caller alerts
 * and skips, and does not disable or cancel.
 */
async function resolveAccountSubscription(
  candidate: Candidate,
): Promise<
  | { kind: 'present'; subscription: Stripe.Subscription }
  | { kind: 'absent' }
  | { kind: 'wrong_customer'; subscription: Stripe.Subscription; customerId: string }
> {
  if (!candidate.subscriptionId) return { kind: 'absent' };
  const subscription = await retrieveIfExists(candidate.subscriptionId);
  if (!subscription) return { kind: 'absent' };
  const customerId = await customerIdOnRecord(candidate);
  const subscriptionCustomerId = stripeCustomerIdOf(subscription.customer);
  if (!customerId || subscriptionCustomerId === customerId) {
    return { kind: 'present', subscription };
  }
  return { kind: 'wrong_customer', subscription, customerId };
}

/**
 * The customer id the next decision trusts.
 *
 * A consistent read of the row wins over the id the scan copied. The scan
 * can still name the customer this account had when the run started.
 */
async function customerIdOnRecord(candidate: Candidate): Promise<string | undefined> {
  const stored = await getSubscription(candidate.orgId, {
    projectionExpression: 'stripeCustomerId',
    consistentRead: true,
  });
  return stored?.stripeCustomerId ?? candidate.stripeCustomerId;
}

async function alertForeignSubscription(
  subscription: Stripe.Subscription,
  candidate: Candidate,
  customerId: string,
): Promise<void> {
  console.warn(
    '[grace-period-enforcer] Not acting on a subscription that belongs to another customer',
    {
      orgId: candidate.orgId,
      subscriptionId: subscription.id,
      stripeCustomerId: customerId,
    },
  );
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.CancelSkipped,
    eventType: 'grace-period-enforcer',
    orgId: candidate.orgId,
    customerId,
    subscriptionId: subscription.id,
    stripeStatus: subscription.status,
    reason: 'wrong_customer',
  });
}

async function retrieveIfExists(subscriptionId: string): Promise<Stripe.Subscription | undefined> {
  try {
    return await getStripeClient().subscriptions.retrieve(subscriptionId);
  } catch (err) {
    if (isStripeResourceMissing(err)) return undefined;
    throw err;
  }
}

// Trial expired — move the row into the grace period the console would have
// started, with the same deadline, then write-lock the tenant. Only while the
// row is still trialing: a card added since the scan has ended the trial.
async function startTrialGrace(candidate: Candidate, now: Date): Promise<CandidateOutcome> {
  // An expired trial row can still name a contract subscription. Moving it
  // into grace would let a later run cancel that subscription. A missing
  // subscription is the same when the row is manual or the customer is tagged.
  const resolved = await resolveAccountSubscription(candidate);
  if (resolved.kind === 'wrong_customer') {
    await alertForeignSubscription(resolved.subscription, candidate, resolved.customerId);
    return 'skipped';
  }
  const subscription = resolved.kind === 'present' ? resolved.subscription : undefined;
  if (
    subscription &&
    (await contractSubscriptionMustNotBeCanceled(subscription, candidate.orgId))
  ) {
    return 'skipped';
  }
  if (
    !subscription &&
    (await keepAccountWhenSubscriptionMissing({
      orgId: candidate.orgId,
      stripeCustomerId: candidate.stripeCustomerId,
    }))
  ) {
    return 'skipped';
  }
  try {
    await updateSubscriptionByUser(candidate, {
      UpdateExpression:
        'SET subscriptionStatus = :status, gracePeriodEndsAt = :grace, updatedAt = :now',
      ExpressionAttributeValues: {
        ':status': { S: SubscriptionStatus.GracePeriod },
        // The scan sets the deadline on every start_grace candidate.
        ':grace': { S: candidate.gracePeriodEndsAt! },
        ':now': { S: now.toISOString() },
        ':trialing': { S: SubscriptionStatus.Trialing },
      },
      ConditionExpression: 'subscriptionStatus = :trialing',
    });
  } catch (err) {
    if (!isConditionalCheckFailure(err)) throw err;
    return 'skipped';
  }
  return ensureTenantWriteLocked(candidate);
}

// Non-expired grace period — ensure every orchestrator tenant is write-locked.
// The sync helper probes each orchestrator's live status first, so redundant
// lock calls are skipped and a tenant that is already `disabled` is never
// downgraded back to `write-locked`.
async function ensureTenantWriteLocked(candidate: Candidate): Promise<CandidateOutcome> {
  const outcomes = await syncTenantStatusInProvisionedNetworks(candidate.orgId, 'write-locked');

  if (outcomes.length === 0) {
    console.warn('[grace-period-enforcer] No ready tenant on any orchestrator, skipping', {
      userId: candidate.userId,
      orgId: candidate.orgId,
    });
    return 'skipped';
  }

  const updated = outcomes.filter((o) => o.outcome === 'updated');
  for (const o of updated) {
    console.log('[grace-period-enforcer] Tenant write-locked', {
      userId: candidate.userId,
      orgId: candidate.orgId,
      orchestrator: o.orchestratorId,
      tenantId: o.tenantId,
    });
  }

  // The sync helper never throws; re-raise per-region failures so the
  // candidate is counted as failed and retried on the next run.
  assertTenantSyncSucceeded(outcomes);

  if (updated.length === 0) return 'skipped';

  // Activation saves the row before it unlocks the tenant, so a lock that
  // landed after its unlock shows here as a row no longer in grace.
  const row = await getSubscription(candidate.orgId, {
    consistentRead: true,
    projectionExpression: 'subscriptionStatus',
  });
  if (row?.subscriptionStatus === SubscriptionStatus.Active) {
    assertTenantSyncSucceeded(
      await syncTenantStatusInProvisionedNetworks(candidate.orgId, 'active'),
    );
    return 'skipped';
  }
  return 'write_locked';
}
