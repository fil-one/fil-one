import { BillingMode, SubscriptionStatus } from '@filone/shared';
import { getOrgProfile } from '../lib/org-profile.ts';
import {
  scanSubscriptions,
  USAGE_REPORT_SUBSCRIPTIONS,
  type ScannedSubscription,
} from '../lib/subscription-store.ts';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import type { UsageReportingWorkerPayload } from './usage-reporting-worker.ts';

const lambda = new LambdaClient({});

interface SubscriptionRecord {
  pk: string;
  orgId: string;
  /** From the row, or from a legacy pk; lets the worker close out the record when self-healing. */
  userId?: string;
  /** Absent when a contract row has not had a subscription id recorded yet. */
  subscriptionId?: string;
  stripeCustomerId: string;
  /**
   * Absent for a contract row. Its stored period goes stale, because webhook
   * writes skip a manual row, so the worker reads the period from Stripe.
   */
  currentPeriodStart?: string;
  subscriptionStatus: string;
  /** Present only when this manual row is a contract. */
  billingMode?: typeof BillingMode.Contract;
  /**
   * Copied when the billing row stores a finite number. The worker decides
   * whether that number is a usable cap.
   */
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
}

/**
 * A finite number from the billing row, or nothing.
 *
 * A string, a missing attribute, or a non-finite number stays off the payload.
 * A negative number is still copied: the worker's fallback is what rejects it.
 */
function storedTrialCap(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export async function handler(): Promise<void> {
  const workerFunctionName = process.env.USAGE_WORKER_FUNCTION_NAME!;
  const reportDate = new Date().toISOString().split('T')[0];

  console.log('[usage-orchestrator] Starting usage reporting', { reportDate });

  const records = await scanActiveSubscriptionRecords();

  console.log('[usage-orchestrator] Found subscriptions', { count: records.length });

  if (records.length === 0) return;

  let invoked = 0;
  let failed = 0;

  for (const record of records) {
    // Tenant resolution lives in the worker; the orchestrator passes only the
    // org id (plus billing fields and the org name for Stripe metadata sync).
    const orgName = await resolveOrgName(record.orgId);

    const payload: UsageReportingWorkerPayload = {
      orgId: record.orgId,
      userId: record.userId,
      orgName,
      subscriptionId: record.subscriptionId,
      stripeCustomerId: record.stripeCustomerId,
      ...(record.currentPeriodStart ? { currentPeriodStart: record.currentPeriodStart } : {}),
      subscriptionStatus: record.subscriptionStatus,
      ...(record.billingMode ? { billingMode: record.billingMode } : {}),
      reportDate,
      ...(record.trialStorageLimitBytes !== undefined
        ? { trialStorageLimitBytes: record.trialStorageLimitBytes }
        : {}),
      ...(record.trialEgressLimitBytes !== undefined
        ? { trialEgressLimitBytes: record.trialEgressLimitBytes }
        : {}),
    };

    if (await invokeUsageWorker(workerFunctionName, payload)) {
      invoked++;
    } else {
      failed++;
    }
  }

  console.log('[usage-orchestrator] Complete', {
    uniqueOrgs: records.length,
    invoked,
    failed,
  });
}

/**
 * The orgs to meter this run: one record per org, so a Stripe meter is never
 * fed twice for one tenant. A second row for an org names both subscription ids
 * in the scan's collision warning, because billing the wrong one is the whole
 * cost of getting this wrong.
 */
async function scanActiveSubscriptionRecords(): Promise<SubscriptionRecord[]> {
  return scanSubscriptions<SubscriptionRecord>({
    job: 'usage-orchestrator',
    ...USAGE_REPORT_SUBSCRIPTIONS,
    select: selectUsageReport,
  });
}

/**
 * One org's usage-report payload, or nothing when the row should not be metered.
 *
 * An unmarked manual row is dropped even if the scan returned it. A contract
 * row is metered without its stored period: that date goes stale, and the
 * worker reads the open period from Stripe.
 */
function selectUsageReport(
  record: Record<string, unknown>,
  owner: ScannedSubscription,
): SubscriptionRecord | undefined {
  if (!record.subscriptionStatus) {
    console.warn('[usage-orchestrator] Missing subscriptionStatus, skipping', {
      orgId: owner.orgId,
    });
    return undefined;
  }

  const isContract = isContractRow(record);
  if (record.subscriptionStatus === SubscriptionStatus.Manual && !isContract) return undefined;
  if (!isContract && !record.currentPeriodStart) {
    console.warn('[usage-orchestrator] Missing currentPeriodStart, skipping', {
      orgId: owner.orgId,
    });
    return undefined;
  }

  const selected: SubscriptionRecord = {
    ...owner,
    stripeCustomerId: record.stripeCustomerId as string,
    subscriptionStatus: record.subscriptionStatus as string,
  };
  if (typeof record.subscriptionId === 'string') selected.subscriptionId = record.subscriptionId;
  if (!isContract) selected.currentPeriodStart = record.currentPeriodStart as string;
  if (isContract) selected.billingMode = BillingMode.Contract;
  const trialStorageLimitBytes = storedTrialCap(record.trialStorageLimitBytes);
  const trialEgressLimitBytes = storedTrialCap(record.trialEgressLimitBytes);
  if (trialStorageLimitBytes !== undefined)
    selected.trialStorageLimitBytes = trialStorageLimitBytes;
  if (trialEgressLimitBytes !== undefined) selected.trialEgressLimitBytes = trialEgressLimitBytes;
  return selected;
}

function isContractRow(record: Record<string, unknown>): boolean {
  return (
    record.subscriptionStatus === SubscriptionStatus.Manual &&
    record.billingMode === BillingMode.Contract
  );
}

/** Best-effort org name for Stripe metadata sync; `undefined` if the org has no profile/name. */
async function resolveOrgName(orgId: string): Promise<string | undefined> {
  const orgProfile = await getOrgProfile(orgId);
  return orgProfile?.name?.S;
}

async function invokeUsageWorker(
  workerFunctionName: string,
  payload: UsageReportingWorkerPayload,
): Promise<boolean> {
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: workerFunctionName,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify(payload)),
      }),
    );
    return true;
  } catch (error) {
    console.error('[usage-orchestrator] Failed to invoke worker', {
      orgId: payload.orgId,
      error,
    });
    return false;
  }
}
