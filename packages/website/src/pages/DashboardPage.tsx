import { lazy, Suspense, useRef, useState } from 'react';
import { PlusIcon, XIcon } from '@phosphor-icons/react/dist/ssr';
import { useQuery } from '@tanstack/react-query';
import { Link as AppLink } from '../components/Link';

const UsageTrends = lazy(() => import('./UsageTrends'));

import { PageLayout } from '../components/PageLayout.js';
import { Button } from '../components/Button';
import { IconButton } from '../components/IconButton';
import { Badge, type BadgeColor } from '../components/Badge';
import { Card } from '../components/Card';
import { ProgressBar } from '../components/ProgressBar';
import { Skeleton } from '../components/Skeleton';
import { formatBytes } from '@filone/shared';

import { PlanId, SubscriptionStatus, getTrialCapLimits, getUsageLimits } from '@filone/shared';

import { getUsage, getBilling, getActivity } from '../lib/api.js';
import { daysUntil, formatDateTime, formatDaysLeft } from '../lib/time.js';
import { costDisclosure, formatCents, planTitle, pricingLine } from '../lib/billing-view.js';
import { queryKeys, USAGE_STALE_TIME } from '../lib/query-client.js';
import { RequirePermission } from '../components/RequirePermission';
import { ACTIVITY_LIMIT, RecentActivityFeed } from './RecentActivityFeed';
import { useHasPermission } from '../lib/use-permissions.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusBadgeProps(status: SubscriptionStatus): { label: string; color: BadgeColor } {
  switch (status) {
    case SubscriptionStatus.Trialing:
      return { label: 'Trial', color: 'blue' };
    case SubscriptionStatus.Active:
    case SubscriptionStatus.Manual:
      return { label: 'Active', color: 'green' };
    case SubscriptionStatus.PastDue:
      return { label: 'Past Due', color: 'amber' };
    case SubscriptionStatus.Canceled:
      return { label: 'Canceled', color: 'red' };
    case SubscriptionStatus.GracePeriod:
      return { label: 'Grace Period', color: 'amber' };
    case SubscriptionStatus.Inactive:
      return { label: 'No plan', color: 'grey' };
    default: {
      // A new SubscriptionStatus member must fail the typecheck here rather
      // than silently render the raw enum string as a badge.
      const _never: never = status;
      return { label: String(_never), color: 'grey' };
    }
  }
}

// ---------------------------------------------------------------------------
// Skeleton
// ---------------------------------------------------------------------------

/**
 * Stands in for the cards below the heading while usage loads. The heading and
 * its action sit outside it, in `DashboardLayout`, so they render immediately.
 */
function DashboardSkeleton() {
  return (
    <div role="status" aria-label="Loading dashboard">
      <div className="mb-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
        {['plan', 'storage', 'egress'].map((card) => (
          <Skeleton key={card} className="h-[157px] rounded-xl" />
        ))}
      </div>
      <Skeleton className="mb-5 h-[88px] rounded-xl" />
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}

/** The page heading and its action, shared by the loading and loaded states. */
function DashboardLayout({
  headingRef,
  children,
}: {
  headingRef?: React.Ref<HTMLHeadingElement>;
  children: React.ReactNode;
}) {
  return (
    <PageLayout
      title="Dashboard"
      headingId="dashboard-heading"
      headingRef={headingRef}
      action={
        <RequirePermission permission="buckets.create">
          <Button
            id="dashboard-new-bucket-button"
            variant="ghost"
            size="sm"
            icon={PlusIcon}
            href="/buckets/create"
          >
            New bucket
          </Button>
        </RequirePermission>
      }
    >
      {children}
    </PageLayout>
  );
}

/**
 * How full a trial meter is.
 *
 * A cap of zero is already met, so the meter reads full. Any other positive
 * cap is usage over that cap. A paid plan's unlimited sentinel draws no meter.
 */
function trialUsagePercent(isTrialing: boolean, usedBytes: number, capBytes: number): number {
  if (isTrialing && capBytes === 0) return 100;
  if (capBytes <= 0) return 0;
  return Math.round((usedBytes / capBytes) * 100);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

// eslint-disable-next-line max-lines-per-function, complexity/complexity
export function DashboardPage() {
  const [trialBannerVisible, setTrialBannerVisible] = useState(true);
  // Dismissing removes the button that held focus, so focus moves to the page
  // heading rather than dropping to the document body.
  const headingRef = useRef<HTMLHeadingElement>(null);
  function dismissTrialBanner() {
    setTrialBannerVisible(false);
    headingRef.current?.focus();
  }

  // Money is `billing.view`. A Member's dashboard used to sit on a skeleton
  // forever waiting for a request that returns 403, so the plan panels are now
  // the only thing that depends on billing, and they are simply absent for a
  // role that cannot read it.
  const mayReadBilling = useHasPermission('billing.view');
  // The feed is a preview of the audit log, so it shows to the roles that may
  // open the audit page, Owner and Admin, and links there.
  const mayViewAuditLog = useHasPermission('audit.view');

  const { data: usage, isPending: usagePending } = useQuery({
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
  // a live observer, so nothing collects the answer this query already has, and
  // react-query keeps serving it once the query is disabled — the plan card,
  // the trial banner and the cost estimate would all keep rendering after a
  // demotion. Reading it here makes every derived value go absent at once.
  const billing = mayReadBilling ? billingData : undefined;

  // The feed loads and fails on its own: the rest of the dashboard does not
  // wait for it, and a failure shows in the card rather than as an empty feed.
  const activityQuery = useQuery({
    queryKey: queryKeys.activityRecent(ACTIVITY_LIMIT),
    queryFn: () => getActivity({ limit: ACTIVITY_LIMIT }),
    enabled: mayViewAuditLog,
  });

  // Usage alone decides whether there is a page: every counter reads it, and it
  // is `buckets.read`, which every role holds.
  if (usagePending || !usage) {
    return (
      <DashboardLayout headingRef={headingRef}>
        <DashboardSkeleton />
      </DashboardLayout>
    );
  }

  const isTrialing = billing?.subscription.status === SubscriptionStatus.Trialing;
  const isActivePaid = billing?.subscription.status === SubscriptionStatus.Active;
  const isInactive = billing?.subscription.status === SubscriptionStatus.Inactive;
  // Positive check for paid-plan copy (pricing, cost estimate): planId `none`
  // and the trial both stay excluded, instead of inferring "paid" from
  // !isTrialing.
  const isPayAsYouGo = billing?.subscription.planId === PlanId.PayAsYouGo;
  const trialDaysLeft =
    isTrialing && billing?.subscription.trialEndsAt
      ? daysUntil(billing.subscription.trialEndsAt)
      : null;
  const trialEndsLabel = billing?.subscription.trialEndsAt
    ? `Expires ${formatDateTime(billing.subscription.trialEndsAt)}`
    : undefined;

  const badge = billing ? statusBadgeProps(billing.subscription.status) : null;
  // The rate comes from the price the org is billed on. This card used to
  // multiply by a hardcoded $4.99 per TB, so an org on a quoted price was shown
  // an estimate for a rate it does not pay.
  const cost = billing ? costDisclosure(billing.subscription, usage.storage.usedBytes) : null;

  const trialCaps = getTrialCapLimits(billing?.subscription);
  const limits = isActivePaid ? getUsageLimits(true) : trialCaps;
  const storagePct = trialUsagePercent(
    isTrialing,
    usage.storage.usedBytes,
    limits.storageLimitBytes,
  );
  const egressPct = trialUsagePercent(isTrialing, usage.egress.usedBytes, limits.egressLimitBytes);

  return (
    <DashboardLayout headingRef={headingRef}>
      {/* Trial banner */}
      {isTrialing && trialBannerVisible && (
        <div className="mb-5 flex flex-col gap-3 rounded-xl bg-brand-50/60 px-5 py-3.5 ring-1 ring-brand-100 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <Badge color="blue" size="sm" strength="strong" description={trialEndsLabel}>
              {trialDaysLeft !== null ? formatDaysLeft(trialDaysLeft) : 'TRIAL'}
            </Badge>
            <p className="text-ui">
              <span className="font-medium text-zinc-900">Free trial:</span>
              <span className="text-zinc-500">
                {' '}
                add a payment method to unlock unlimited storage at $5.99/TB
              </span>
            </p>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto">
            <Button variant="primary" size="sm" href="/billing">
              Upgrade
            </Button>
            <IconButton
              icon={XIcon}
              aria-label="Dismiss trial banner"
              onClick={dismissTrialBanner}
              size="md"
              className="rounded-md focus-visible:brand-outline"
            />
          </div>
        </div>
      )}

      {/* Top row: Plan · Storage · Egress. The plan card is absent, not
             skeletal, for a role that cannot read billing — the counters beside
             it are `buckets.read` and stand on their own. */}
      <div
        className={`mb-3 grid grid-cols-1 gap-3 ${billing ? 'lg:grid-cols-3' : 'lg:grid-cols-2'}`}
      >
        {/* Plan card */}
        {billing && badge && (
          <Card className="flex flex-col justify-between sm:h-[157px]">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className="text-meta font-medium uppercase tracking-wider text-zinc-500">
                  PLAN
                </span>
                <span data-testid="subscription-status" data-status={billing.subscription.status}>
                  {isTrialing && trialDaysLeft !== null && (
                    <Badge color="blue" size="sm" description={trialEndsLabel}>
                      {formatDaysLeft(trialDaysLeft)}
                    </Badge>
                  )}
                  {!isTrialing && (
                    <Badge color={badge.color} size="sm">
                      {badge.label}
                    </Badge>
                  )}
                </span>
              </div>
              <span className="text-xl font-medium text-zinc-900">
                {planTitle(billing.subscription)}
              </span>
              {isTrialing && (
                <p className="mt-0.5 text-meta text-zinc-500">
                  {formatBytes(trialCaps.storageLimitBytes)} storage ·{' '}
                  {formatBytes(trialCaps.egressLimitBytes)} egress included
                </p>
              )}
              {isInactive && (
                <p className="mt-0.5 text-meta text-zinc-500">
                  Choose a plan to start storing data
                </p>
              )}
              {isPayAsYouGo && billing && (
                <p className="mt-0.5 text-meta text-zinc-500">
                  {pricingLine(billing.subscription)} · no egress fees
                </p>
              )}
              {billing.subscription.planId === PlanId.Manual && (
                <p className="mt-0.5 text-meta text-zinc-500">
                  {pricingLine(billing.subscription)}
                </p>
              )}
            </div>
            <div>
              {isTrialing || isInactive ? (
                <AppLink href="/billing" className="text-xs">
                  {isInactive ? 'Choose a plan' : 'Upgrade'}
                </AppLink>
              ) : (
                <AppLink href="/billing" className="text-xs">
                  Manage plan
                </AppLink>
              )}
            </div>
          </Card>
        )}

        {/* Storage card */}
        <Card className="flex flex-col justify-between sm:h-[157px]">
          <div>
            <span className="mb-1 block text-meta font-medium uppercase tracking-wider text-zinc-500">
              STORAGE
            </span>
            <div className="flex items-baseline gap-1.5">
              <span className="text-xl font-medium text-zinc-900">
                {formatBytes(usage.storage.usedBytes)}
              </span>
              {isTrialing && (
                <span className="text-ui text-zinc-500">
                  / {formatBytes(trialCaps.storageLimitBytes)}
                </span>
              )}
            </div>
          </div>
          {isTrialing && <ProgressBar value={storagePct} size="sm" label="Storage usage" />}
          {/* Only where the price states a rate. A quoted price has no single
              per-TB number, and the Billing tab is where that total lives. */}
          {cost?.kind === 'estimate' && (
            <div className="flex items-center justify-between border-t border-zinc-200 pt-3">
              <span className="text-meta text-zinc-500">Est. monthly cost</span>
              <span className="text-ui font-medium text-zinc-900">{formatCents(cost.cents)}</span>
            </div>
          )}
        </Card>

        {/* Egress card */}
        <Card className="flex flex-col justify-between sm:h-[157px]">
          <div>
            <span className="mb-1 block text-meta font-medium uppercase tracking-wider text-zinc-500">
              EGRESS
            </span>
            <div className="flex items-baseline gap-1.5">
              <span className="text-xl font-medium text-zinc-900">
                {formatBytes(usage.egress.usedBytes)}
              </span>
              {isTrialing && (
                <span className="text-ui text-zinc-500">
                  / {formatBytes(trialCaps.egressLimitBytes)}
                </span>
              )}
            </div>
          </div>
          {isTrialing && <ProgressBar value={egressPct} size="sm" label="Egress usage" />}
          {isPayAsYouGo && (
            <div className="flex items-center border-t border-zinc-200 pt-3">
              <span className="text-meta text-zinc-500">No egress fees · unlimited</span>
            </div>
          )}
        </Card>
      </div>

      {/* Buckets · Objects · API Keys — single card with vertical dividers */}
      <Card
        padding="none"
        className="mb-5 grid grid-cols-1 divide-y divide-zinc-200 lg:grid-cols-3 lg:divide-x lg:divide-y-0"
      >
        <div className="min-w-0 px-5 py-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-meta font-medium uppercase tracking-wider text-zinc-500">
              BUCKETS
            </span>
            <AppLink href="/buckets" className="text-meta">
              View all
            </AppLink>
          </div>
          <div className="flex flex-wrap items-baseline gap-x-1">
            <span className="min-w-0 text-xl font-medium text-zinc-900 wrap-anywhere">
              {usage.buckets.count.toLocaleString()}
            </span>
            <span className="text-meta text-zinc-500">total</span>
          </div>
        </div>
        <div className="min-w-0 px-5 py-4">
          <span className="mb-1.5 block text-meta font-medium uppercase tracking-wider text-zinc-500">
            OBJECTS
          </span>
          <div className="flex flex-wrap items-baseline gap-x-1">
            <span className="min-w-0 text-xl font-medium text-zinc-900 wrap-anywhere">
              {usage.objects.count.toLocaleString()}
            </span>
            <span className="text-meta text-zinc-500">total</span>
          </div>
        </div>
        <div className="min-w-0 px-5 py-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-meta font-medium uppercase tracking-wider text-zinc-500">
              API KEYS
            </span>
            <AppLink href="/api-keys" className="text-meta">
              View all
            </AppLink>
          </div>
          <div className="flex flex-wrap items-baseline gap-x-1">
            <span className="min-w-0 text-xl font-medium text-zinc-900 wrap-anywhere">
              {usage.accessKeys.count.toLocaleString()}
            </span>
            <span className="text-meta text-zinc-500">total</span>
          </div>
        </div>
      </Card>

      {/* Filecoin Sealing Status — hidden until event system is ready.
             Re-enable with <SealingStatus /> from ../components/SealingStatus.
             https://linear.app/filecoin-foundation/issue/FIL-77/object-sealing-live-updates-dashboard */}

      {/* Usage Trends */}
      <Suspense fallback={<div className="mb-6" style={{ height: 200 }} />}>
        <UsageTrends />
      </Suspense>

      {/* Recent Activity */}
      {mayViewAuditLog && (
        <Card>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-xs font-medium uppercase tracking-wider text-zinc-500">
              Recent Activity
            </h2>
            <AppLink href="/audit" className="text-meta">
              View all
            </AppLink>
          </div>

          <RecentActivityFeed
            activityQuery={activityQuery}
            hasResources={usage.buckets.count > 0 || usage.accessKeys.count > 0}
          />
        </Card>
      )}
    </DashboardLayout>
  );
}
