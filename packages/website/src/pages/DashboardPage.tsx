import { PlusIcon } from '@phosphor-icons/react/dist/ssr';
import { useQuery } from '@tanstack/react-query';

import {
  getTrialCapLimits,
  type AccessKey,
  type BillingInfo,
  type UsageResponse,
} from '@filone/shared';

import { Alert } from '../components/Alert';
import { Button } from '../components/Button';
import { Card } from '../components/Card';
import { Link as AppLink } from '../components/Link';
import { PageLayout } from '../components/PageLayout.js';
import { RequirePermission } from '../components/RequirePermission';
import { Skeleton } from '../components/Skeleton';
import { getActivity, getBilling, getMe, getUsage } from '../lib/api.js';
import { ME_STALE_TIME, queryKeys, USAGE_STALE_TIME } from '../lib/query-client.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { AttentionList } from './dashboard/AttentionList.js';
import { getAttentionItems } from './dashboard/attention.js';
import { ConnectCard, useVisibleAccessKeys } from './dashboard/ConnectCard.js';
import { SectionHeader } from './dashboard/SectionHeader.js';
import { SetupCard, isSetupComplete, type SetupProgress } from './dashboard/SetupCard.js';
import { UsagePanel } from './dashboard/UsagePanel.js';
import { YourBuckets } from './dashboard/YourBuckets.js';
import { ACTIVITY_LIMIT, RecentActivityFeed } from './RecentActivityFeed';

/**
 * The console's home. Its one job is to answer "is anything wrong, and what
 * should I do next?" for this org and this role. Reporting lives on the
 * Buckets and Billing pages; this page links there.
 *
 * Top to bottom: what needs attention (nothing, when nothing does), then either
 * the setup steps (an org that has stored nothing) or usage, then the buckets
 * people come here to open beside the org's activity, then how to connect.
 *
 * What each role sees is chosen here, from permissions, rather than by letting
 * panels drop out and the grid reflow around the gap.
 */
export function DashboardPage() {
  const mayReadBilling = useHasPermission('billing.view');
  const mayManageBilling = useHasPermission('billing.manage');
  const mayViewAuditLog = useHasPermission('audit.view');
  const mayCreateBuckets = useHasPermission('buckets.create');
  const mayCreateKeys = useHasPermission('keys.create');
  const mayListKeys = useHasPermission('keys.manage_own');
  const mayInvite = useHasPermission('members.manage');

  // Same options as `usePermissions`, so this observer adds no refetches of its own.
  const { data: me } = useQuery({
    queryKey: queryKeys.me,
    queryFn: () => getMe(),
    staleTime: ME_STALE_TIME,
  });

  const usageQuery = useQuery({
    queryKey: queryKeys.usage,
    queryFn: getUsage,
    staleTime: USAGE_STALE_TIME,
  });

  const { data: billingData } = useQuery({
    queryKey: queryKeys.billing,
    queryFn: getBilling,
    enabled: mayReadBilling,
  });
  // Read through the permission, not just the `enabled` flag. A mounted page is
  // a live observer, so react-query keeps serving an answer it already has once
  // the query is disabled; after a demotion the plan, caps and cost would all
  // keep rendering. Reading it here makes every derived value go absent at once.
  const billing = mayReadBilling ? billingData : undefined;

  const keysQuery = useVisibleAccessKeys({ enabled: mayListKeys });

  // The feed loads and fails on its own: the rest of the dashboard does not
  // wait for it, and a failure shows in the card rather than as an empty feed.
  const activityQuery = useQuery({
    queryKey: queryKeys.activityRecent(ACTIVITY_LIMIT),
    queryFn: () => getActivity({ limit: ACTIVITY_LIMIT }),
    enabled: mayViewAuditLog,
  });

  const usage = usageQuery.data;
  const setupProgress = usage ? getSetupProgress(usage) : null;
  // The setup card leads the page until the first upload. While it does, the
  // empty cards below it stay quiet, so "Create bucket" is asked for once.
  const pendingSetup =
    setupProgress && !isSetupComplete(setupProgress) && (mayCreateBuckets || mayCreateKeys)
      ? setupProgress
      : null;
  const showSetup = pendingSetup !== null;

  const attentionItems = getDashboardAttention({
    billing,
    mayManageBilling,
    usage,
    keys: keysQuery.data?.keys,
  });

  return (
    <PageLayout
      eyebrow="Dashboard"
      title={me?.orgName || 'Dashboard'}
      headingId="dashboard-heading"
      action={
        <RequirePermission permission="buckets.create">
          <Button
            id="dashboard-new-bucket-button"
            variant="primary"
            size="sm"
            icon={PlusIcon}
            href="/buckets/create"
          >
            New bucket
          </Button>
        </RequirePermission>
      }
    >
      {!usage ? (
        usageQuery.isPending ? (
          <DashboardSkeleton />
        ) : (
          // Usage is `buckets.read`, which every role holds, so a failure here
          // is the request failing, not a permission. The old page sat on its
          // skeleton forever in this state.
          <div className="flex flex-col gap-6">
            <AttentionList items={attentionItems} />
            <Alert
              variant="red"
              title="The dashboard could not load"
              description="Usage figures did not arrive. Your data is not affected."
              action={
                <Button variant="ghost" size="sm" onClick={() => void usageQuery.refetch()}>
                  Try again
                </Button>
              }
            />
          </div>
        )
      ) : (
        <div className="flex flex-col gap-6">
          <AttentionList items={attentionItems} />

          {/* A ReadOnly user cannot act on any step, so they get usage instead. */}
          {pendingSetup ? (
            <SetupCard
              progress={pendingSetup}
              name={me?.name}
              mayCreateBuckets={mayCreateBuckets}
              mayCreateKeys={mayCreateKeys}
              mayInvite={mayInvite}
            />
          ) : (
            <UsagePanel usage={usage} billing={billing} />
          )}

          <div className={mayViewAuditLog ? 'grid grid-cols-1 gap-4 lg:grid-cols-2' : ''}>
            <YourBuckets totalCount={usage.buckets.count} quiet={showSetup} />
            {mayViewAuditLog && (
              <Card padding="none" className="flex flex-col">
                <SectionHeader
                  title="Organization activity"
                  action={<AppLink href="/audit">View audit log</AppLink>}
                />
                <RecentActivityFeed
                  activityQuery={activityQuery}
                  hasResources={usage.buckets.count > 0 || usage.accessKeys.count > 0}
                  quiet={showSetup}
                />
              </Card>
            )}
          </div>

          {mayListKeys && <ConnectCard />}
        </div>
      )}
    </PageLayout>
  );
}

function getSetupProgress(usage: UsageResponse): SetupProgress {
  return {
    hasBucket: usage.buckets.count > 0,
    hasKey: usage.accessKeys.count > 0,
    hasObject: usage.objects.count > 0,
  };
}

/** The trial's caps, from the org's own overrides where it has them. */
/**
 * Billing and key rows need no usage figures, so they still show when usage
 * fails to load: a failed payment must not hide behind a usage error.
 */
function getDashboardAttention({
  billing,
  mayManageBilling,
  usage,
  keys,
}: {
  billing: BillingInfo | undefined;
  mayManageBilling: boolean;
  usage: UsageResponse | undefined;
  keys: readonly AccessKey[] | undefined;
}) {
  return getAttentionItems({
    billing,
    mayManageBilling,
    storageUsedBytes: usage?.storage.usedBytes ?? 0,
    egressUsedBytes: usage?.egress.usedBytes ?? 0,
    ...trialCaps(billing),
    keys,
  });
}

function trialCaps(billing: BillingInfo | undefined) {
  const caps = getTrialCapLimits(billing?.subscription);
  return {
    trialStorageLimitBytes: caps.storageLimitBytes,
    trialEgressLimitBytes: caps.egressLimitBytes,
  };
}

/** Shaped like the loaded page, so nothing jumps when usage lands. */
function DashboardSkeleton() {
  return (
    <div role="status" aria-label="Loading dashboard" className="flex flex-col gap-6">
      <Skeleton className="h-72 rounded-xl" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Skeleton className="h-56 rounded-xl" />
        <Skeleton className="h-56 rounded-xl" />
      </div>
    </div>
  );
}
