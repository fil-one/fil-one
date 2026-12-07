import { lazy, Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';

import {
  SubscriptionStatus,
  formatBytes,
  getTrialCapLimits,
  type BillingInfo,
  type UsageResponse,
  type UsageTrendsPeriod,
} from '@filone/shared';

import { Badge } from '../../components/Badge';
import { Card } from '../../components/Card';
import { Link as AppLink } from '../../components/Link';
import { ProgressBar } from '../../components/ProgressBar';
import { Skeleton } from '../../components/Skeleton';
import { getUsageTrends } from '../../lib/api.js';
import { costDisclosure, formatCents, planTitle, statusBadge } from '../../lib/billing-view.js';
import { queryKeys, USAGE_STALE_TIME } from '../../lib/query-client.js';
import { daysUntil, formatDateTime, formatDaysLeft } from '../../lib/time.js';
import { CHART_HEIGHT, normalizeSeries, type UsageMetric } from '../UsageTrends.js';
import { CAP_CRITICAL_RATIO, CAP_WARNING_RATIO } from './attention.js';
import { SegmentedControl } from './SegmentedControl.js';

const UsageChart = lazy(() => import('../UsageTrends.js'));

/**
 * The dashboard offers the two day-resolution windows. The API also answers
 * '24h', but storage is near-flat inside a day and whether the upstream
 * metrics store hourly readings at all is unverified, so hourly belongs on a
 * usage page rather than here.
 */
const PERIODS = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
] as const satisfies ReadonlyArray<{ value: UsageTrendsPeriod; label: string }>;

/**
 * How full a trial meter is, or null for no meter. A cap of zero is already
 * met, so it reads full; anything else is usage over the cap.
 */
export function getMeterPercent(usedBytes: number, capBytes: number): number {
  if (capBytes === 0) return 100;
  return Math.round((usedBytes / capBytes) * 100);
}

/**
 * The meter's colour, on the same thresholds as the Needs attention items, so
 * a warning above and the meter it refers to never disagree.
 */
export function getMeterTone(usedBytes: number, capBytes: number): 'brand' | 'amber' | 'red' {
  const ratio = capBytes === 0 ? 1 : usedBytes / capBytes;
  if (ratio >= CAP_CRITICAL_RATIO) return 'red';
  if (ratio >= CAP_WARNING_RATIO) return 'amber';
  return 'brand';
}

/**
 * Usage, and what it costs, in one card. The metric cells along the top are
 * the chart's tabs: each shows its current figure, and selecting one switches
 * what the chart below plots.
 */
export function UsagePanel({
  usage,
  billing,
}: {
  usage: UsageResponse;
  /** Absent for a role without `billing.view`: the plan, caps and cost go with it. */
  billing?: BillingInfo;
}) {
  const [metric, setMetric] = useState<UsageMetric>('storage');
  const [period, setPeriod] = useState<UsageTrendsPeriod>('7d');

  const trendsQuery = useQuery({
    queryKey: queryKeys.usageTrends(period),
    queryFn: () => getUsageTrends(period),
    staleTime: USAGE_STALE_TIME,
  });
  const regionsReporting = trendsQuery.data ? normalizeSeries(trendsQuery.data).complete : null;

  const subscription = billing?.subscription;
  const isTrialing = subscription?.status === SubscriptionStatus.Trialing;
  const caps = isTrialing ? getTrialCapLimits(subscription) : null;
  const cost = subscription ? costDisclosure(subscription, usage.storage.usedBytes) : null;

  return (
    <Card padding="none" role="region" aria-labelledby="usage-heading">
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-zinc-200 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h2 id="usage-heading" className="text-ui font-medium text-zinc-900">
            Usage
          </h2>
          {subscription && <PlanStatus billing={billing} />}
        </div>
        {regionsReporting === false && (
          <span className="text-meta text-amber-700">
            A region is not reporting, so figures may be low
          </span>
        )}
      </div>

      <div
        role="group"
        aria-label="Metric"
        className={clsx(
          'grid grid-cols-1 divide-y divide-zinc-200 border-b border-zinc-200 sm:divide-x sm:divide-y-0',
          cost && cost.kind !== 'none' ? 'sm:grid-cols-3' : 'sm:grid-cols-2',
        )}
      >
        <MetricCell
          label="Storage"
          sublabel="Stored now"
          value={formatBytes(usage.storage.usedBytes)}
          selected={metric === 'storage'}
          onSelect={() => setMetric('storage')}
          meter={
            caps ? { usedBytes: usage.storage.usedBytes, capBytes: caps.storageLimitBytes } : null
          }
        />
        <MetricCell
          label="Egress"
          // The usage endpoint reports a rolling 30 days. The trial cap is one
          // budget across the trial; for a 30-day trial the windows match, but
          // the label says what the number is rather than what it stands for.
          sublabel="Last 30 days"
          value={formatBytes(usage.egress.usedBytes)}
          selected={metric === 'egress'}
          onSelect={() => setMetric('egress')}
          meter={
            caps ? { usedBytes: usage.egress.usedBytes, capBytes: caps.egressLimitBytes } : null
          }
        />
        {cost?.kind === 'estimate' && (
          <CostCell
            value={formatCents(cost.cents)}
            note={cost.minimumApplied ? 'Monthly minimum applies' : 'At today’s storage'}
          />
        )}
        {cost?.kind === 'agreement' && <CostCell value="Per your agreement" note="See invoices" />}
      </div>

      <div className="flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-meta text-zinc-500">
            {metric === 'storage'
              ? 'Storage held at the end of each day'
              : 'Egress served each day'}
          </p>
          <SegmentedControl label="Period" value={period} onChange={setPeriod} options={PERIODS} />
        </div>
        <Suspense
          fallback={<Skeleton className="w-full rounded-lg" style={{ height: CHART_HEIGHT }} />}
        >
          <UsageChart metric={metric} query={trendsQuery} />
        </Suspense>
      </div>
    </Card>
  );
}

/**
 * The plan's name and, only where it needs attention, its state. A plan in good
 * standing gets no pill (see `statusBadge`), and a trial gets its countdown.
 * Kept as the `subscription-status` hook the e2e suite reads.
 */
function PlanStatus({ billing }: { billing?: BillingInfo }) {
  if (!billing) return null;
  const { subscription } = billing;
  const badge = statusBadge(subscription.status);
  const isTrialing = subscription.status === SubscriptionStatus.Trialing;
  const trialDays =
    isTrialing && subscription.trialEndsAt ? daysUntil(subscription.trialEndsAt) : null;

  return (
    <span
      data-testid="subscription-status"
      data-status={subscription.status}
      className="flex items-center gap-1.5 text-meta text-zinc-500"
    >
      <span aria-hidden="true">·</span>
      {/* Plain text: the plan is a label here, not a destination. Billing is
          one click away from the cost cell and the sidebar. */}
      <span>{planTitle(subscription)}</span>
      {trialDays !== null && (
        <Badge
          color="blue"
          size="sm"
          description={
            subscription.trialEndsAt
              ? `Ends ${formatDateTime(subscription.trialEndsAt)}`
              : undefined
          }
        >
          {formatDaysLeft(trialDays)}
        </Badge>
      )}
      {badge && (
        <Badge color={badge.tone} size="sm">
          {badge.label}
        </Badge>
      )}
    </span>
  );
}

function MetricCell({
  label,
  sublabel,
  value,
  selected,
  onSelect,
  meter,
}: {
  label: string;
  sublabel: string;
  value: string;
  selected: boolean;
  onSelect: () => void;
  meter: { usedBytes: number; capBytes: number } | null;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={clsx(
        'relative flex flex-col gap-2 px-4 py-3.5 text-left transition-colors duration-150 focus-visible:z-10 focus-visible:brand-outline',
        // The other cell recedes onto grey with muted text.
        // `-mb-px` lets the selected cell paint over the divider below it, so it
        // opens onto the chart like a tab.
        selected ? '-mb-px bg-white' : 'bg-zinc-50 hover:bg-zinc-100',
      )}
    >
      <span className="flex items-baseline justify-between gap-2">
        <span
          className={clsx(
            'text-ui font-medium transition-colors duration-150',
            selected ? 'text-zinc-900' : 'text-zinc-500',
          )}
        >
          {label}
        </span>
        <span className="text-meta text-zinc-500">{sublabel}</span>
      </span>
      <span className="flex items-baseline gap-1.5">
        <span
          className={clsx(
            'text-xl font-medium tabular-nums transition-colors duration-150',
            selected ? 'text-zinc-900' : 'text-zinc-500',
          )}
        >
          {value}
        </span>
        {meter && <span className="text-ui text-zinc-500">of {formatBytes(meter.capBytes)}</span>}
      </span>
      {meter && (
        <ProgressBar
          value={getMeterPercent(meter.usedBytes, meter.capBytes)}
          size="sm"
          tone={getMeterTone(meter.usedBytes, meter.capBytes)}
          label={`${label} used of trial allowance`}
        />
      )}
    </button>
  );
}

/** Not a tab: there is no cost series to chart yet, so it links to Billing instead. */
function CostCell({ value, note }: { value: string; note: string }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3.5">
      <span className="flex items-baseline justify-between gap-2">
        <span className="text-ui font-medium text-zinc-900">Estimated this month</span>
        <AppLink href="/billing" className="text-meta">
          Billing
        </AppLink>
      </span>
      <span className="text-xl font-medium text-zinc-900 tabular-nums">{value}</span>
      <span className="text-meta text-zinc-500">{note}</span>
    </div>
  );
}
