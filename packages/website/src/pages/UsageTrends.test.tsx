import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { UsageDataPoint, UsageTrendsResponse } from '@filone/shared';

import { UsageChart, getTrendsState, normalizeSeries, type UsageMetric } from './UsageTrends.js';

// ---------------------------------------------------------------------------
// Fixtures + helpers
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const LAST_DAY = Date.UTC(2026, 7, 27, 23, 59, 59, 999);

function series(values: number[]): UsageDataPoint[] {
  return values.map((value, i) => ({
    date: new Date(LAST_DAY - (values.length - 1 - i) * DAY).toISOString(),
    value,
  }));
}

function trends(overrides: Partial<UsageTrendsResponse> = {}): UsageTrendsResponse {
  return {
    storage: series([10, 20, 30]),
    objects: series([1, 2, 3]),
    egress: series([100, 200, 300]),
    complete: true,
    ...overrides,
  };
}

/** Only the fields the chart reads; the rest of a query result does not matter here. */
function queryResult(
  state: Partial<UseQueryResult<UsageTrendsResponse>>,
): UseQueryResult<UsageTrendsResponse> {
  // The chart reads three fields of a large union type; building a full result
  // for each test would bury what the test is about.
  return {
    isPending: false,
    data: undefined,
    refetch: vi.fn(),
    ...state,
  } as UseQueryResult<UsageTrendsResponse>;
}

function renderChart(metric: UsageMetric, state: Partial<UseQueryResult<UsageTrendsResponse>>) {
  return render(<UsageChart metric={metric} query={queryResult(state)} />);
}

// ---------------------------------------------------------------------------
// State selection
// ---------------------------------------------------------------------------

describe('getTrendsState', () => {
  it.each<[string, UsageTrendsResponse | undefined, UsageMetric, string]>([
    ['no response', undefined, 'storage', 'no-data'],
    ['no days reported', trends({ storage: [], egress: [] }), 'storage', 'no-data'],
    ['an incomplete response', trends({ complete: false }), 'storage', 'no-data'],
    [
      'all-zero storage on a complete response',
      trends({ storage: series([0, 0]) }),
      'storage',
      'no-usage',
    ],
    [
      'all-zero egress on a complete response',
      trends({ egress: series([0, 0]) }),
      'egress',
      'no-usage',
    ],
    ['storage with readings', trends(), 'storage', 'ready'],
    ['egress with readings', trends(), 'egress', 'ready'],
  ])('treats %s as the expected state', (_name, response, metric, expected) => {
    expect(getTrendsState(normalizeSeries(response), metric)).toBe(expected);
  });

  it('treats a response with no egress series as no data rather than no egress', () => {
    // An older handler omits the field entirely: a gap, not zero traffic.
    const response = { storage: series([10]), objects: series([1]), complete: true };
    expect(getTrendsState(normalizeSeries(response as UsageTrendsResponse), 'egress')).toBe(
      'no-data',
    );
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

describe('UsageChart', () => {
  it('lists only the selected metric by day for screen readers', () => {
    renderChart('egress', { data: trends() });

    const table = screen.getByRole('table', { name: 'Egress by day' });
    expect(table).toHaveTextContent('300 B');
    expect(table).not.toHaveTextContent('30 B');
  });

  it('shows a skeleton while the series loads', () => {
    renderChart('storage', { isPending: true });

    expect(screen.getByRole('status', { name: 'Loading usage chart' })).toBeInTheDocument();
  });

  it('retries when the series never loaded', () => {
    const refetch = vi.fn();
    renderChart('storage', { data: undefined, refetch });

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(refetch).toHaveBeenCalledOnce();
  });

  it('names the next step when the account has stored nothing', () => {
    renderChart('storage', { data: trends({ storage: series([0, 0, 0]) }) });

    expect(screen.getByText('No storage yet')).toBeInTheDocument();
  });

  it('does not claim the account is empty when a region did not report', () => {
    renderChart('storage', { data: trends({ storage: series([0, 0]), complete: false }) });

    expect(screen.getByText('No usage data for this period')).toBeInTheDocument();
    expect(screen.queryByText('No storage yet')).not.toBeInTheDocument();
  });
});
