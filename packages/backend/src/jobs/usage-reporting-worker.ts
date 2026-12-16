import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getDynamoClient } from '../lib/ddb-client.ts';
import { Resource } from 'sst';
import {
  BillingMode,
  getTrialCapLimits,
  formatBytes,
  type TenantStatus,
  type TrialCapOverrides,
} from '@filone/shared';
import { collectSubscriptionPages, decideContractMeter } from '../lib/contract-billing.ts';
import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
} from '../lib/contract-billing-alert.ts';
import {
  getCustomerExistence,
  getStripeClient,
  isStripeResourceMissing,
  updateCustomerMetadata,
} from '../lib/stripe-client.ts';
import { startDeletionFromStripe } from '../lib/deletion-from-stripe.ts';
import { emitStripeCustomersOutOfSync } from '../lib/usage-worker-metrics.ts';
import { STRIPE_METADATA_KEYS } from '../lib/stripe-metadata.ts';
import { reportOrgUsage, type AggregateUsage } from '../lib/org-usage-report.ts';
import { isOrgDeletedOrDeleting } from '../lib/org-profile.ts';
import { syncTenantStatusInProvisionedNetworks } from '../lib/region-helpers.ts';

const dynamo = getDynamoClient();

export interface UsageReportingWorkerPayload {
  orgId: string;
  /**
   * The member who owns the org's Stripe customer, read off the billing row.
   * Absent for a row that carries no `userId` attribute; without it the
   * deleted-customer reconciliation is skipped until the next daily run.
   */
  userId?: string;
  orgName?: string;
  /**
   * Absent when the billing row names no Stripe subscription. A contract row
   * in that state is not metered.
   */
  subscriptionId?: string;
  stripeCustomerId: string;
  /**
   * The stored period for a self-serve row. Absent for a contract: the worker
   * reads the subscription's current period from Stripe, because the dates on
   * a manual row go stale.
   */
  currentPeriodStart?: string;
  subscriptionStatus: string;
  /**
   * Set when the billing row is a contract. The worker then meters that
   * subscription and does not start account deletion if its customer is gone.
   */
  billingMode?: typeof BillingMode.Contract;
  /**
   * Trial cap overrides copied from the billing row. Absent when that row has
   * no such attribute; enforcement then uses the product defaults.
   */
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
  reportDate: string;
}

async function enforceTenantLocks({
  orgId,
  currentStorageBytes,
  totalEgressBytes,
  trialCaps,
}: {
  orgId: string;
  currentStorageBytes: number;
  totalEgressBytes: number;
  trialCaps: TrialCapOverrides;
}): Promise<string> {
  const limits = getTrialCapLimits(trialCaps);
  // Determine desired status (disabled > write-locked > active).
  let desired: TenantStatus;
  if (totalEgressBytes >= limits.egressLimitBytes) {
    desired = 'disabled';
  } else if (currentStorageBytes >= limits.storageLimitBytes) {
    desired = 'write-locked';
  } else {
    desired = 'active';
  }

  // The numbers the comparison used, including a default filled in for a
  // missing or unusable override. A later run can see why the tenant moved.
  console.log('[usage-worker] Enforcing trial caps', {
    orgId,
    storageLimitBytes: limits.storageLimitBytes,
    egressLimitBytes: limits.egressLimitBytes,
    currentStorageBytes,
    totalEgressBytes,
    to: desired,
  });

  const outcomes = await syncTenantStatusInProvisionedNetworks(orgId, desired);

  const updated = outcomes.filter((o) => o.outcome === 'updated');
  if (updated.length > 0) {
    console.log('[usage-worker] Updated tenant status', {
      orgId,
      to: desired,
      regions: updated.map((o) => o.orchestratorId),
      currentStorageBytes,
      totalEgressBytes,
    });
  }

  const failed = outcomes.filter((o) => o.outcome === 'error');
  if (failed.length > 0) {
    // Per-region details were already logged by the sync helper. A failed
    // region still differs from the desired status, so the next run retries it.
    return `error:sync-failed:${failed.map((o) => o.orchestratorId).join(',')}`;
  }

  return desired;
}

export async function handler(event: UsageReportingWorkerPayload): Promise<void> {
  const {
    orgId,
    userId,
    orgName,
    subscriptionId,
    stripeCustomerId,
    subscriptionStatus,
    reportDate,
  } = event;
  const isContract = event.billingMode === BillingMode.Contract;

  const meterEventName = process.env.STRIPE_METER_EVENT_NAME;
  if (!meterEventName) {
    throw new Error('STRIPE_METER_EVENT_NAME env var is not set');
  }

  // The payload predates the deletion: metering a customer being torn down,
  // and the lock sync below would fight teardown over the tenant status.
  if (await isOrgDeletedOrDeleting(orgId)) {
    console.warn('[usage-worker] Org is deleted or being deleted, skipping', { orgId });
    return;
  }

  const now = new Date().toISOString();
  const isTrial = subscriptionStatus === 'trialing';
  const currentPeriodStart = isContract
    ? await resolveContractPeriodStart({
        orgId,
        customerId: stripeCustomerId,
        subscriptionId,
        meterEventName,
      })
    : event.currentPeriodStart;
  if (!currentPeriodStart || !subscriptionId) return;

  const usage = await reportOrgUsage({
    orgId,
    subscriptionId,
    stripeCustomerId,
    currentPeriodStart,
    to: now,
    meterEventName,
  });
  if (!usage) return;

  const { aggregate, averageStorageGbUsed } = usage;

  const { orgSyncAction, lockAction } = await resolveOrgSyncAndLockActions({
    orgId,
    userId,
    orgName,
    stripeCustomerId,
    isTrial,
    aggregate,
    meterCustomerMissing: usage.customerMissing,
    isContract,
    trialCaps: {
      trialStorageLimitBytes: event.trialStorageLimitBytes,
      trialEgressLimitBytes: event.trialEgressLimitBytes,
    },
  });

  await writeUsageAuditRecord({
    orgId,
    subscriptionId,
    stripeCustomerId,
    currentPeriodStart,
    subscriptionStatus,
    reportDate,
    averageStorageBytesUsed: aggregate.averageStorageBytesUsed,
    averageStorageGbUsed,
    totalEgressBytes: aggregate.totalEgressBytes,
    sampleCount: aggregate.sampleCount,
    lockAction,
    reportedToStripe: usage.reported,
    orgSyncAction,
  });
}

/**
 * Runs the org metadata sync, deleted-customer reconciliation, and trial-lock steps,
 * returning the audit actions. When Stripe reports the customer missing, the
 * reconciliation path replaces the normal steps; a customer verified alive
 * falls back to normal lock enforcement. Also emits the
 * StripeCustomersOutOfSync metric.
 */
async function resolveOrgSyncAndLockActions(params: {
  orgId: string;
  userId: string | undefined;
  orgName: string | undefined;
  stripeCustomerId: string;
  isTrial: boolean;
  aggregate: AggregateUsage;
  meterCustomerMissing: boolean;
  isContract: boolean;
  trialCaps: TrialCapOverrides;
}): Promise<{ orgSyncAction: string; lockAction: string }> {
  const { orgId, userId, orgName, stripeCustomerId, isTrial, aggregate, trialCaps, isContract } =
    params;

  let customerMissing = params.meterCustomerMissing;
  let orgSyncAction: string;
  if (customerMissing) {
    orgSyncAction = 'skipped:customer-missing';
  } else {
    const syncResult = await syncOrgMetadata({
      stripeCustomerId,
      orgName,
      currentStorageBytes: aggregate.currentStorageBytes,
    });
    orgSyncAction = syncResult.action;
    customerMissing = syncResult.customerMissing;
  }

  const enforceLocks = () =>
    resolveLockAction({
      isTrial,
      orgId,
      currentStorageBytes: aggregate.currentStorageBytes,
      totalEgressBytes: aggregate.totalEgressBytes,
      trialCaps,
    });

  if (!customerMissing) {
    emitStripeCustomersOutOfSync(0);
    return { orgSyncAction, lockAction: await enforceLocks() };
  }

  // The Stripe customer appears to be gone. Instead of the normal steps, try
  // to reconcile our state (billing record + tenant status) with Stripe's —
  // trial lock enforcement is moot for a tenant being disabled.
  const reconciliation = await reconcileDeletedCustomer({
    orgId,
    userId,
    stripeCustomerId,
    isContract,
  });
  emitStripeCustomersOutOfSync(reconciliation.outOfSync ? 1 : 0);
  // A null lockAction means the customer is alive (transient
  // resource_missing), so this run must still enforce trial locks normally.
  return {
    orgSyncAction: reconciliation.orgSyncAction,
    lockAction: reconciliation.lockAction ?? (await enforceLocks()),
  };
}

/**
 * Trial lock enforcement applies to every provisioned region. Each region's
 * live status is probed via its own orchestrator and reconciled with the
 * desired status (syncTenantStatusInProvisionedNetworks), so partial failures
 * self-heal on the next run.
 */
async function resolveLockAction(params: {
  isTrial: boolean;
  orgId: string;
  currentStorageBytes: number;
  totalEgressBytes: number;
  trialCaps: TrialCapOverrides;
}): Promise<string> {
  if (!params.isTrial) return 'skipped:paid';
  return safeEnforceTrialLocks(params);
}

async function safeEnforceTrialLocks(params: {
  orgId: string;
  currentStorageBytes: number;
  totalEgressBytes: number;
  trialCaps: TrialCapOverrides;
}): Promise<string> {
  try {
    return await enforceTenantLocks(params);
  } catch (error) {
    console.error('[usage-worker] Failed to enforce tenant locks', {
      orgId: params.orgId,
      error,
    });
    return `error:${(error as Error).message}`;
  }
}

async function syncOrgMetadata(params: {
  stripeCustomerId: string;
  orgName: string | undefined;
  currentStorageBytes: number;
}): Promise<{ action: string; customerMissing: boolean }> {
  if (!params.orgName && params.currentStorageBytes === 0) {
    return { action: 'skipped:nothing-to-sync', customerMissing: false };
  }
  try {
    const metadata: Record<string, string> = {
      [STRIPE_METADATA_KEYS.storageUsed]: formatBytes(params.currentStorageBytes),
    };
    if (params.orgName) metadata[STRIPE_METADATA_KEYS.organizationName] = params.orgName;
    await updateCustomerMetadata(params.stripeCustomerId, metadata);
    return { action: 'ok', customerMissing: false };
  } catch (error) {
    if (isStripeResourceMissing(error)) {
      console.warn('[usage-worker] Stripe customer missing — skipping org metadata sync', {
        stripeCustomerId: params.stripeCustomerId,
        code: (error as { code?: string }).code,
      });
      return { action: 'skipped:customer-missing', customerMissing: true };
    }
    console.error('[usage-worker] Failed to sync org metadata', {
      stripeCustomerId: params.stripeCustomerId,
      error,
    });
    return { action: `error:${(error as Error).message}`, customerMissing: false };
  }
}

/**
 * Reconciles our state with Stripe after a resource_missing signal: when the
 * customer is confirmed deleted, disables the tenant in every provisioned
 * region and marks the billing record canceled, taking the org out of future
 * usage-reporting runs. The getCustomerExistence verification is load-bearing:
 * a customer this account has never seen (plain 404 instead of a
 * deleted-stub) points at a key/account misconfiguration where blindly
 * reconciling would wrongly disable every tenant — refuse and alert instead.
 */
async function reconcileDeletedCustomer(params: {
  orgId: string;
  userId: string | undefined;
  stripeCustomerId: string;
  isContract: boolean;
}): Promise<{
  orgSyncAction: string;
  /** null → the customer turned out to be alive; run normal lock enforcement. */
  lockAction: string | null;
  /** true when the customer is still missing and its state was NOT reconciled this run. */
  outOfSync: boolean;
}> {
  const { orgId, userId, stripeCustomerId, isContract } = params;

  const existence = await getCustomerExistence(stripeCustomerId);
  if (existence === 'not-in-account') {
    console.error(
      '[usage-worker] Stripe customer not found in this account — refusing to reconcile; check the configured Stripe key/account',
      { orgId, userId, stripeCustomerId },
    );
    return {
      orgSyncAction: 'error:customer-not-in-account',
      lockAction: 'skipped:customer-missing',
      outOfSync: true,
    };
  }
  if (existence === 'exists') {
    // The resource_missing that got us here was transient/anomalous; the
    // customer is alive, so there is nothing to reconcile and nothing out of
    // sync.
    console.warn(
      '[usage-worker] Stripe reported the customer missing but it exists — skipping reconciliation',
      {
        orgId,
        userId,
        stripeCustomerId,
      },
    );
    return {
      orgSyncAction: 'error:customer-missing-but-exists',
      lockAction: null,
      outOfSync: false,
    };
  }

  // A contract customer who disappears is an alert for a person, not a reason
  // to tear the account down. The webhook raises that alert; this run only
  // records that it did not start deletion.
  if (isContract) {
    console.warn(
      '[usage-worker] Contract Stripe customer is deleted; not starting account deletion',
      { orgId, userId, stripeCustomerId },
    );
    return {
      orgSyncAction: 'skipped:contract',
      lockAction: 'skipped:contract',
      outOfSync: false,
    };
  }

  // No userId gate. The deletion is committed against the org, which the scan
  // already names; the user id feeds the logs and nowhere else. Skipping on a missing one left the tenant enabled for a
  // customer Stripe had deleted, and the log line promised a next run that
  // would find the same absent attribute and skip again.
  await startDeletionFromStripe({
    ...(userId ? { userId } : {}),
    customerId: stripeCustomerId,
    orgId,
    caller: 'usage-worker',
  });

  console.log('[usage-worker] Started deletion for a deleted Stripe customer', {
    orgId,
    userId,
    stripeCustomerId,
  });
  return { orgSyncAction: 'reconciled:customer-deleted', lockAction: 'disabled', outOfSync: false };
}

/**
 * The open period on the contract subscription, read from Stripe.
 *
 * The id on the row is checked, not trusted: a canceled, untagged, or closed
 * subscription is skipped and alerted. A missing subscription is the same.
 * The period comes from the one metered item. The event is still
 * `meterEventName`. A different meter on that item is skipped and alerted.
 * Any other Stripe error is rethrown so the Lambda retries.
 *
 * TODO(sc-1808): a contract with no open period yet, including one whose
 * first period is still in the future, is not metered. The billing-modes PRD
 * leaves that schedule open. Stored dates on the row are not a fallback.
 */
async function resolveContractPeriodStart(input: {
  orgId: string;
  customerId: string;
  subscriptionId: string | undefined;
  /** `STRIPE_METER_EVENT_NAME`. A contract item on another meter is not reported. */
  meterEventName: string;
}): Promise<string | undefined> {
  const stripe = getStripeClient();
  const decision = await decideContractMeter({
    subscriptionId: input.subscriptionId,
    stripeCustomerId: input.customerId,
    meterEventName: input.meterEventName,
    nowMs: Date.now(),
    retrieveSubscription: (id) => stripe.subscriptions.retrieve(id),
    retrieveMeter: (meterId) => stripe.billing.meters.retrieve(meterId),
    retrieveCustomer: (id) => stripe.customers.retrieve(id),
    listCustomerSubscriptions: (customerId) =>
      collectSubscriptionPages((startingAfter) =>
        stripe.subscriptions.list({
          customer: customerId,
          status: 'all',
          limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        }),
      ),
    isResourceMissing: isStripeResourceMissing,
  });
  if (!decision.ok) {
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.UsageSkipped,
      eventType: 'usage-reporting-worker',
      orgId: input.orgId,
      customerId: input.customerId,
      subscriptionId: input.subscriptionId,
      reason: decision.reason,
    });
    return undefined;
  }
  return decision.periodStart;
}

async function writeUsageAuditRecord(params: {
  orgId: string;
  subscriptionId: string;
  stripeCustomerId: string;
  currentPeriodStart: string;
  subscriptionStatus: string;
  reportDate: string;
  averageStorageBytesUsed: number;
  averageStorageGbUsed: number;
  totalEgressBytes: number;
  sampleCount: number;
  lockAction: string;
  reportedToStripe: boolean;
  orgSyncAction: string;
}): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60; // 365 days
  await dynamo.send(
    new PutItemCommand({
      TableName: Resource.BillingTable.name,
      Item: marshall({
        pk: `ORG#${params.orgId}`,
        sk: `USAGE_REPORT#${params.reportDate}`,
        orgId: params.orgId,
        subscriptionId: params.subscriptionId,
        stripeCustomerId: params.stripeCustomerId,
        currentPeriodStart: params.currentPeriodStart,
        subscriptionStatus: params.subscriptionStatus,
        reportDate: params.reportDate,
        averageStorageBytesUsed: params.averageStorageBytesUsed,
        averageStorageGbUsed: params.averageStorageGbUsed,
        totalEgressBytes: params.totalEgressBytes,
        sampleCount: params.sampleCount,
        reportedToStripe: params.reportedToStripe,
        lockAction: params.lockAction,
        orgSyncAction: params.orgSyncAction,
        createdAt: new Date().toISOString(),
        ttl,
      }),
    }),
  );
}
