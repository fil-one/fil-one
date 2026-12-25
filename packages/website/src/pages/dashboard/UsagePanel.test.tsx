import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PlanId, SubscriptionStatus } from '@filone/shared';
import type {
  BillingInfo,
  UsageResponse,
  UsageTrendsPeriod,
  UsageTrendsResponse,
} from '@filone/shared';

const mockGetUsageTrends = vi.fn<(period: UsageTrendsPeriod) => Promise<UsageTrendsResponse>>();

vi.mock('../../lib/api.js', () => ({
  getUsageTrends: (period: UsageTrendsPeriod) => mockGetUsageTrends(period),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

import { getMeterPercent, getMeterTone, UsagePanel } from './UsagePanel.js';

const GB = 1_000_000_000;

const USAGE_WITH_900_GB_EGRESS: UsageResponse = {
  storage: { usedBytes: 400 * GB },
  egress: { usedBytes: 900 * GB },
  buckets: { count: 1 },
  objects: { count: 1 },
  accessKeys: { count: 1 },
};

const TRIAL: BillingInfo = {
  subscription: { planId: PlanId.FreeTrial, status: SubscriptionStatus.Trialing },
};

function trendsWithEgress(egressByDay: number[]): UsageTrendsResponse {
  const days = egressByDay.map((value, i) => ({ date: `2026-01-0${i + 1}T23:59:59.999Z`, value }));
  return { storage: days, objects: [], egress: days, complete: true };
}

function renderPanel({ billing }: { billing?: BillingInfo } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <UsagePanel usage={USAGE_WITH_900_GB_EGRESS} billing={billing} />
    </QueryClientProvider>,
  );
}

function getEgressCell() {
  return within(screen.getByRole('group', { name: 'Metric' })).getByRole('button', {
    name: /^Egress/,
  });
}

function choosePeriod(name: '7 days' | '30 days') {
  fireEvent.click(screen.getByRole('button', { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUsageTrends.mockResolvedValue(trendsWithEgress([1 * GB]));
});

describe('UsagePanel period', () => {
  it('opens on 30 days, for the control, the chart and the egress figure', () => {
    renderPanel();

    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
    expect(mockGetUsageTrends.mock.calls).toStrictEqual([['30d']]);
    expect(getEgressCell()).toHaveTextContent(/^EgressLast 30 days900 GB$/);
  });

  it('sums the daily egress under a 7-day label once 7 days is chosen', async () => {
    mockGetUsageTrends.mockResolvedValue(trendsWithEgress([10 * GB, 20 * GB, 5 * GB]));
    renderPanel();

    choosePeriod('7 days');

    await within(getEgressCell()).findByText('35 GB');
    expect(getEgressCell()).toHaveTextContent(/^EgressLast 7 days35 GB$/);
  });

  it('returns to the 30-day figure and label when 30 days is chosen again', async () => {
    mockGetUsageTrends.mockResolvedValue(trendsWithEgress([35 * GB]));
    renderPanel();
    choosePeriod('7 days');
    await within(getEgressCell()).findByText('35 GB');

    choosePeriod('30 days');

    expect(getEgressCell()).toHaveTextContent(/^EgressLast 30 days900 GB$/);
  });

  it('keeps storage as the amount stored now when the period changes', () => {
    renderPanel();

    choosePeriod('7 days');

    expect(screen.getByRole('button', { name: /^Storage/ })).toHaveTextContent(
      /^StorageStored now400 GB$/,
    );
  });

  it('shows 0 B for a week in which every region reported no egress', async () => {
    mockGetUsageTrends.mockResolvedValue(trendsWithEgress([0, 0]));
    renderPanel();

    choosePeriod('7 days');

    expect(await within(getEgressCell()).findByText('0 B')).toBeInTheDocument();
  });

  it('shows no egress figure while the 7-day data loads', () => {
    // Never settles, so the 7-day data stays loading.
    mockGetUsageTrends.mockReturnValue(new Promise(() => {}));
    renderPanel();

    choosePeriod('7 days');

    expect(getEgressCell()).toHaveTextContent(/^EgressLast 7 daysLoading$/);
  });

  it.each<[string, () => Promise<UsageTrendsResponse>]>([
    ['fails to load', () => Promise.reject(new Error('any trends error'))],
    [
      'has no egress series',
      () => {
        const { egress: _egress, ...withoutEgress } = trendsWithEgress([5 * GB]);
        // Cast because a deployed handler that predates `egress` leaves it out, which the type rules out.
        return Promise.resolve(withoutEgress as UsageTrendsResponse);
      },
    ],
    [
      'is missing a region',
      () => Promise.resolve({ ...trendsWithEgress([5 * GB]), complete: false }),
    ],
  ])('says egress is unavailable when the 7-day data %s', async (_case, respond) => {
    mockGetUsageTrends.mockImplementation(respond);
    renderPanel();

    choosePeriod('7 days');

    await within(getEgressCell()).findByText('Unavailable');
    expect(getEgressCell()).toHaveTextContent(/^EgressLast 7 daysUnavailable$/);
  });
});

describe('UsagePanel trial caps', () => {
  it('measures 30-day egress against the trial cap', () => {
    renderPanel({ billing: TRIAL });

    expect(getEgressCell()).toHaveTextContent(/900 GBof 2 TB$/);
    expect(within(getEgressCell()).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '45');
  });

  it('never measures 7-day egress against the trial cap', async () => {
    mockGetUsageTrends.mockResolvedValue(trendsWithEgress([35 * GB]));
    renderPanel({ billing: TRIAL });

    choosePeriod('7 days');

    await within(getEgressCell()).findByText('35 GB');
    expect(getEgressCell()).toHaveTextContent(/^EgressLast 7 days35 GB$/);
    expect(within(getEgressCell()).queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('keeps the storage meter when 7 days is chosen', () => {
    renderPanel({ billing: TRIAL });

    choosePeriod('7 days');

    expect(
      screen.getByRole('progressbar', { name: 'Storage used of trial allowance' }),
    ).toBeInTheDocument();
  });
});

describe('getMeterPercent', () => {
  it.each([
    [0, 100, 0],
    [333, 1000, 33],
    [150, 100, 150],
    [0, 0, 100],
  ] as const)('shows %i of %i as %i%', (used, cap, percent) => {
    expect(getMeterPercent(used, cap)).toBe(percent);
  });
});

describe('getMeterTone', () => {
  it.each([
    [0, 100, 'brand'],
    [79, 100, 'brand'],
    [80, 100, 'amber'],
    [94, 100, 'amber'],
    [95, 100, 'red'],
    [0, 0, 'red'],
  ] as const)('colours %i of %i as %s', (used, cap, tone) => {
    expect(getMeterTone(used, cap)).toBe(tone);
  });
});
