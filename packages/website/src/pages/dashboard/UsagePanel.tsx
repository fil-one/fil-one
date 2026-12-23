import { lazy, Suspense, useState } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { clsx } from 'clsx';

import {
  SubscriptionStatus,
  formatBytes,
  getTrialCapLimits,
  type BillingInfo,
  type UsageResponse,
  type UsageTrendsPeriod,
  type UsageTrendsResponse,
} from '@filone/shared';

import { Badge } from '../../components/Badge';
import { Card } from '../../components/Card';
import { Link as AppLink } from '../../components/Link';
import { ProgressBar } from '../../components/ProgressBar';
import { Skeleton } from '../../components/Skeleton';
import { getUsageTrends } from '../../lib/api.js';
import { costDisclosure, formatCents, planTitle } from '../../lib/billing-view.js';
import { queryKeys, USAGE_STALE_TIME } from '../../lib/query-client.js';
import { daysUntil, formatDateTime, formatDaysLeft } from '../../lib/time.js';
import { CHART_HEIGHT, getTrendsState, normalizeSeries, type UsageMetric } from '../UsageTrends.js';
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

/** The periods listed above: `'7d' | '30d'`, without the API's `'24h'`. */
type DashboardPeriod = (typeof PERIODS)[number]['value'];

const EGRESS_SUBLABELS: Record<DashboardPeriod, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
};

/** A metric cell's figure. Only `ready` holds a number, so no other state can print one. */
type MetricFigure =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; bytes: number };

/**
 * The egress served over the selected period.
 *
 * The usage endpoint reports a rolling 30 days and nothing shorter, so 7 days is
 * the sum of the chart's daily totals, today's partial day included. It is
 * unavailable exactly when the chart has no data to draw, such as when a region
 * did not answer: its days arrive as zeros, and their sum would understate.
 */
function getEgressFigure(
  period: DashboardPeriod,
  usage: UsageResponse,
  trendsQuery: UseQueryResult<UsageTrendsResponse>,
): MetricFigure {
  if (period === '30d') return { state: 'ready', bytes: usage.egress.usedBytes };
  if (trendsQuery.isPending) return { state: 'loading' };
  const series = normalizeSeries(trendsQuery.data);
  if (getTrendsState(series, 'egress') === 'no-data') return { state: 'unavailable' };
  return { state: 'ready', bytes: series.egress.reduce((sum, day) => sum + day.value, 0) };
}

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
 * the chart's tabs: selecting one switches what the chart below plots. Storage
 * shows what is stored now; egress shows the total for the chart's period.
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
  const [period, setPeriod] = useState<DashboardPeriod>('30d');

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
      <div className="flex min-h-12 items-start justify-between gap-3 border-b border-line px-4 py-2.5 sm:items-center">
        {/* Left: what this is (title, plan, the month's cost) in the small grey
            meta size. Right: where to go, styled as the other cards' links. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <h2 id="usage-heading" className="text-ui font-medium text-zinc-900">
            Usage
          </h2>
          {subscription && <PlanStatus billing={billing} />}
          {cost?.kind === 'estimate' && (
            <CostSummary
              label="Estimated this month"
              value={formatCents(cost.cents)}
              // "Estimated" already says the figure can move. The minimum is the
              // one case worth naming: there the figure will not grow with use.
              note={cost.minimumApplied ? 'monthly minimum' : undefined}
            />
          )}
          {cost?.kind === 'agreement' && <CostSummary label="Billed per your agreement" />}
          {regionsReporting === false && (
            <span className="text-meta text-warning-foreground">
              A region is not reporting, so figures may be low
            </span>
          )}
        </div>
        {/* Pinned top right: the meta line on the left wraps on a phone, and
            the link should not wrap with it onto a line of its own. */}
        {subscription && (
          <span className="shrink-0 text-ui">
            <AppLink href="/billing">View billing</AppLink>
          </span>
        )}
      </div>

      {/* Only the two metrics the chart can plot sit in this row, so every cell
          in it is a tab. Cost has no series to chart, so it lives in the header. */}
      <div
        role="group"
        aria-label="Metric"
        className="grid grid-cols-1 divide-y divide-line border-b border-line sm:grid-cols-2 sm:divide-x sm:divide-y-0"
      >
        <MetricCell
          label="Storage"
          sublabel="Stored now"
          figure={{ state: 'ready', bytes: usage.storage.usedBytes }}
          selected={metric === 'storage'}
          onSelect={() => setMetric('storage')}
          capBytes={caps?.storageLimitBytes}
        />
        <MetricCell
          label="Egress"
          sublabel={EGRESS_SUBLABELS[period]}
          figure={getEgressFigure(period, usage, trendsQuery)}
          selected={metric === 'egress'}
          onSelect={() => setMetric('egress')}
          capBytes={caps?.egressLimitBytes}
          // The trial cap is one budget across the whole trial. For a 30-day
          // trial the 30-day figure covers the same window; a week never does.
          showCap={period === '30d'}
        />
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
 * The plan's name and, during a trial, its countdown. No status pill: a failed
 * payment leads Needs attention and a locked account gets the app-wide banner,
 * so a pill here would say it a third time. Keeps the `subscription-status`
 * hook and its `data-status`, which the e2e suite reads.
 */
function PlanStatus({ billing }: { billing?: BillingInfo }) {
  if (!billing) return null;
  const { subscription } = billing;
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
    </span>
  );
}

function MetricCell({
  label,
  sublabel,
  figure,
  selected,
  onSelect,
  capBytes,
  showCap = true,
}: {
  label: string;
  sublabel: string;
  figure: MetricFigure;
  selected: boolean;
  onSelect: () => void;
  /** The trial's cap on this metric. Absent off a trial. */
  capBytes?: number;
  /** False hides the cap and meter but keeps the meter's space, so the cell holds its height. */
  showCap?: boolean;
}) {
  const meter =
    showCap && capBytes !== undefined && figure.state === 'ready'
      ? { usedBytes: figure.bytes, capBytes }
      : null;

  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={clsx(
        'relative flex flex-col gap-2 px-4 py-3.5 text-left transition-colors duration-150 focus-visible:z-10 focus-visible:brand-outline',
        // The other cell recedes onto grey with muted text.
        // `-mb-px` lets the selected cell paint its own lighter divider over the
        // row's, so it stays joined to the chart but still has an edge. The other
        // cell names the row's divider colour, or its border fades in from black
        // when it is selected.
        selected
          ? '-mb-px border-b border-line-subtle bg-surface'
          : 'border-line bg-surface-subtle hover:bg-control-hover',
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
      <span className="flex h-7 items-baseline gap-1.5">
        {figure.state === 'loading' && (
          <>
            <Skeleton className="h-5 w-20 self-center bg-surface-strong" />
            <span className="sr-only">Loading</span>
          </>
        )}
        {figure.state === 'unavailable' && (
          <span className="self-center text-base font-medium text-zinc-500">Unavailable</span>
        )}
        {figure.state === 'ready' && (
          <span
            className={clsx(
              'text-xl font-medium tabular-nums transition-colors duration-150',
              selected ? 'text-zinc-900' : 'text-zinc-500',
            )}
          >
            {formatBytes(figure.bytes)}
          </span>
        )}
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
      {!meter && capBytes !== undefined && <span aria-hidden="true" className="h-1.5" />}
    </button>
  );
}

/**
 * The month's cost, in the header's meta line after the plan, rather than a
 * cell beside the metric tabs, where it would read as a third tab.
 */
function CostSummary({ label, value, note }: { label: string; value?: string; note?: string }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-1.5 text-meta text-zinc-500">
      {/* Hidden on a phone, where this wraps to a line of its own and a
          leading dot would have nothing before it. */}
      <span aria-hidden="true" className="hidden sm:inline">
        ·
      </span>
      <span>{label}</span>
      {value && <span className="font-medium text-zinc-900 tabular-nums">{value}</span>}
      {note && <span>({note})</span>}
    </span>
  );
}
