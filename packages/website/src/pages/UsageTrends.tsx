import {
  AreaChart,
  Area,
  BarChart,
  Bar,
  CartesianGrid,
  XAxis,
  YAxis,
  ResponsiveContainer,
  Tooltip,
} from 'recharts';
import type { UseQueryResult } from '@tanstack/react-query';
import { ChartLineIcon } from '@phosphor-icons/react/dist/ssr';

import type { UsageDataPoint, UsageTrendsResponse } from '@filone/shared';
import { formatBytes, bytesAxisFormatter } from '@filone/shared';

import { Alert } from '../components/Alert';
import { Button } from '../components/Button';
import { IconBox } from '../components/IconBox.js';
import { Skeleton } from '../components/Skeleton';
import { formatDate, formatDateShort } from '../lib/time.js';
import { niceScale } from '../lib/chart-scale.js';

/**
 * The one chart in the dashboard's usage panel. The panel's metric cells are
 * its tabs: this draws whichever one is selected, so storage and egress share
 * an axis style, a height and a tooltip by construction, and the page no longer
 * shows the same figure twice (once on a stat card, once on a chart card).
 *
 * Lazy-loaded by the dashboard: Recharts is the heaviest thing on the page, and
 * nothing above the chart waits for it.
 */

export type UsageMetric = 'storage' | 'egress';

export const CHART_HEIGHT = 180;

/**
 * Recharts grows a series in from zero over 1500ms by default, well outside the
 * 150/200ms the design system allows, and it replays on every period switch and
 * background refetch. It is also driven by `requestAnimationFrame`, so in a
 * background tab the series sits at frame zero: the chart paints its axes and
 * nothing else. A usage chart should be readable the moment it appears.
 */
const ANIMATE_SERIES = false;

/** Shared axis and gridline styling, so the two metrics cannot drift apart. */
const AXIS_TICK = { fontSize: 11, fill: 'var(--color-zinc-500)' };
/**
 * Room for the widest tick label, `1000 TB`, plus the gap between label and
 * plot. Labels never wrap (the formatter joins number and unit with a
 * non-breaking space), so a narrower gutter clips them at the card's edge.
 */
const Y_AXIS_WIDTH = 52;
const GRID_STROKE = 'var(--color-zinc-200)';
const SERIES_COLOR = 'var(--color-brand-600)';

// ---------------------------------------------------------------------------
// Series helpers
// ---------------------------------------------------------------------------

function seriesMax(series: UsageDataPoint[]): number {
  return series.reduce((max, p) => Math.max(max, p.value), 0);
}

export type NormalizedSeries = {
  /** Whether a response arrived at all, as opposed to one that arrived empty. */
  received: boolean;
  storage: UsageDataPoint[];
  egress: UsageDataPoint[];
  /** Whether the response carried an egress series, as opposed to an empty one. */
  hasEgress: boolean;
  /**
   * Whether every region answered. Defaults to true for a handler that
   * predates the field, matching that handler's all-or-nothing behavior: it
   * either returned a full response or the request failed outright.
   */
  complete: boolean;
};

/**
 * Reads the response defensively, because the type is not a runtime guarantee.
 *
 * `egress` is required on `UsageTrendsResponse`, but a deployed handler that
 * predates it does not send one. A missing series is also not an empty one:
 * charting an absent `egress` as "0 B" would report no traffic on an account
 * that may be serving plenty, on the metric that disables accounts over the
 * trial cap. So an absent series is "no data", never "no usage".
 */
export function normalizeSeries(trends: UsageTrendsResponse | undefined): NormalizedSeries {
  const egress = Array.isArray(trends?.egress) ? trends.egress : undefined;
  return {
    received: trends !== undefined,
    storage: Array.isArray(trends?.storage) ? trends.storage : [],
    egress: egress ?? [],
    hasEgress: egress !== undefined,
    complete: trends?.complete ?? true,
  };
}

/**
 * Which of the two empty states a metric earns, if either.
 *
 * A complete response reporting all zeros means the account is genuinely
 * empty, and the next step is worth naming. A response with no days at all,
 * one missing the series, or one the handler marked incomplete means the
 * metrics pipeline didn't answer: the series are gap-filled to zero on a
 * partial outage, so "no usage yet" there would be inventing a fact.
 */
export type TrendsState = 'no-data' | 'no-usage' | 'ready';

export function getTrendsState(series: NormalizedSeries, metric: UsageMetric): TrendsState {
  const points = metric === 'storage' ? series.storage : series.egress;
  if (!series.received || points.length === 0) return 'no-data';
  if (metric === 'egress' && !series.hasEgress) return 'no-data';
  if (!series.complete) return 'no-data';
  if (seriesMax(points) === 0) return 'no-usage';
  return 'ready';
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

type ChartTooltipProps = {
  active?: boolean;
  payload?: Array<{ value?: number }>;
  label?: string;
  valueLabel: string;
};

function ChartTooltip({ active, payload, label, valueLabel }: ChartTooltipProps) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 shadow-md">
      <p className="text-meta text-zinc-500">{formatDate(label as string)}</p>
      <p className="text-ui font-medium text-zinc-900">
        {formatBytes(payload[0].value ?? 0)}{' '}
        <span className="font-normal text-zinc-500">{valueLabel}</span>
      </p>
    </div>
  );
}

/** Held at the chart height so the panel does not resize when data lands. */
function ChartMessage({ title, description }: { title: string; description: string }) {
  return (
    <div
      className="flex flex-col items-center justify-center gap-2 text-center"
      style={{ height: CHART_HEIGHT }}
    >
      <IconBox icon={ChartLineIcon} color="grey" size="md" />
      <p className="text-sm font-medium text-zinc-900">{title}</p>
      <p className="max-w-xs text-ui text-zinc-500">{description}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const EMPTY_COPY: Record<UsageMetric, { title: string; description: string }> = {
  storage: { title: 'No storage yet', description: 'Upload your first object to start the trend.' },
  egress: { title: 'No egress yet', description: 'Downloads from your buckets appear here.' },
};

export function UsageChart({
  metric,
  query,
}: {
  metric: UsageMetric;
  query: UseQueryResult<UsageTrendsResponse>;
}) {
  if (query.isPending) {
    return (
      <div role="status" aria-label="Loading usage chart">
        <Skeleton className="w-full rounded-lg" style={{ height: CHART_HEIGHT }} />
      </div>
    );
  }

  // A failed refetch keeps the series already loaded, so only a chart that
  // never loaded shows the error.
  if (!query.data) {
    return (
      <div className="flex items-center" style={{ height: CHART_HEIGHT }}>
        <div className="w-full">
          <Alert
            variant="red"
            description="Usage history could not be loaded."
            action={
              <Button variant="ghost" size="sm" onClick={() => void query.refetch()}>
                Try again
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  const series = normalizeSeries(query.data);
  const state = getTrendsState(series, metric);

  if (state === 'no-data') {
    return (
      <ChartMessage
        title="No usage data for this period"
        description="No samples were reported for this window. Check back shortly."
      />
    );
  }
  if (state === 'no-usage') {
    return <ChartMessage {...EMPTY_COPY[metric]} />;
  }

  const data = metric === 'storage' ? series.storage : series.egress;
  const scale = niceScale(seriesMax(data), { tickCount: 5 });
  const formatTick = bytesAxisFormatter(scale.domainMax);
  const valueLabel = metric === 'storage' ? 'stored' : 'served';
  const metricName = metric === 'storage' ? 'Storage' : 'Egress';

  const grid = (
    <CartesianGrid
      horizontal={true}
      vertical={false}
      strokeDasharray="3 3"
      stroke={GRID_STROKE}
      strokeOpacity={0.6}
    />
  );
  const xAxis = (
    <XAxis
      dataKey="date"
      tick={AXIS_TICK}
      axisLine={false}
      tickLine={false}
      tickFormatter={formatDateShort}
      interval="preserveStartEnd"
      minTickGap={24}
      // Pushes the dates down, clear of the y-axis "0" that sits on the baseline.
      tickMargin={12}
    />
  );
  const yAxis = (
    <YAxis
      tick={AXIS_TICK}
      axisLine={false}
      tickLine={false}
      width={Y_AXIS_WIDTH}
      domain={[0, scale.domainMax]}
      ticks={scale.ticks}
      tickFormatter={formatTick}
    />
  );

  return (
    <figure aria-label={`${metricName} by day`} data-testid={`usage-chart-${metric}`}>
      <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
        {metric === 'storage' ? (
          <AreaChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="storageGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={SERIES_COLOR} stopOpacity={0.15} />
                <stop offset="95%" stopColor={SERIES_COLOR} stopOpacity={0} />
              </linearGradient>
            </defs>
            {grid}
            {xAxis}
            {yAxis}
            <Tooltip
              content={<ChartTooltip valueLabel={valueLabel} />}
              cursor={{ stroke: GRID_STROKE, strokeWidth: 1 }}
            />
            {/* `linear`, not `monotone`: these are daily samples, and a spline
                between them draws a curve nobody measured. */}
            <Area
              type="linear"
              dataKey="value"
              fill="url(#storageGradient)"
              stroke={SERIES_COLOR}
              strokeWidth={2}
              dot={false}
              isAnimationActive={ANIMATE_SERIES}
            />
          </AreaChart>
        ) : (
          <BarChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
            {grid}
            {xAxis}
            {yAxis}
            <Tooltip
              content={<ChartTooltip valueLabel={valueLabel} />}
              cursor={{ fill: 'var(--color-zinc-100)', opacity: 0.6 }}
            />
            <Bar
              dataKey="value"
              fill={SERIES_COLOR}
              radius={[2, 2, 0, 0]}
              isAnimationActive={ANIMATE_SERIES}
            />
          </BarChart>
        )}
      </ResponsiveContainer>
      {/* The same figures as text, for anyone who cannot see the chart. */}
      <table className="sr-only">
        <caption>{metricName} by day</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">{metric === 'storage' ? 'Stored' : 'Served'}</th>
          </tr>
        </thead>
        <tbody>
          {data.map((point) => (
            <tr key={point.date}>
              <td>{formatDate(point.date)}</td>
              <td>{formatBytes(point.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

export default UsageChart;
