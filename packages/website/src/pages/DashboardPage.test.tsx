import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OrgRole, PlanId, SubscriptionStatus } from '@filone/shared';
import type { BillingInfo, MeResponse, UsageResponse } from '@filone/shared';

import { ToastProvider } from '../components/Toast/ToastProvider.js';
import { seedPermissions } from '../lib/test-permissions.js';
import { queryKeys } from '../lib/query-client.js';

// ---------------------------------------------------------------------------
// Mocks — the network boundary and the router links the page renders
// ---------------------------------------------------------------------------

const mockGetUsage = vi.fn();
const mockGetUsageTrends = vi.fn();
const mockGetBilling = vi.fn();
const mockGetActivity = vi.fn();
const mockGetMe = vi.fn();
const mockApiRequest = vi.fn();

vi.mock('../lib/api.js', () => ({
  getUsage: (...a: unknown[]) => mockGetUsage(...a),
  getUsageTrends: (...a: unknown[]) => mockGetUsageTrends(...a),
  getBilling: (...a: unknown[]) => mockGetBilling(...a),
  getActivity: (...a: unknown[]) => mockGetActivity(...a),
  // `usePermissions` reads `/me`; a refetch of the seeded cache would otherwise
  // call undefined and error the query the whole page is gated on.
  getMe: (...a: unknown[]) => mockGetMe(...a),
  // The bucket list, the key list and each bucket's size.
  apiRequest: (...a: unknown[]) => mockApiRequest(...a),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

import { DashboardPage } from './DashboardPage.js';
import { ACTIVITY_LIMIT } from './RecentActivityFeed.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TB = 1_000_000_000_000;

const USAGE: UsageResponse = {
  storage: { usedBytes: 1_000 },
  egress: { usedBytes: 500 },
  buckets: { count: 2 },
  objects: { count: 3 },
  accessKeys: { count: 1 },
};

/** An org that has stored nothing yet. */
const EMPTY_USAGE: UsageResponse = {
  ...USAGE,
  storage: { usedBytes: 0 },
  buckets: { count: 0 },
  objects: { count: 0 },
  accessKeys: { count: 0 },
};

function payAsYouGoBilling(): BillingInfo {
  return {
    subscription: {
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      monthlyMinimumCents: 0,
      planName: 'Pay as you go',
      pricePerTbCents: 499,
    },
  };
}

/** An org billed on a price sales quoted: a name, and no single per-TB rate. */
function contractedBilling(): BillingInfo {
  return {
    subscription: {
      planId: PlanId.PayAsYouGo,
      status: SubscriptionStatus.Active,
      planName: 'Business',
      monthlyMinimumCents: 250_000,
    },
  };
}

function trialBilling(extra: Partial<BillingInfo['subscription']> = {}): BillingInfo {
  return {
    subscription: { planId: PlanId.FreeTrial, status: SubscriptionStatus.Trialing, ...extra },
  };
}

function renderPage(role: OrgRole = OrgRole.Owner, me: Partial<MeResponse> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedPermissions(client, role, me);
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <DashboardPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/** The usage panel renders once the page is past its skeleton. */
function findUsagePanel() {
  return screen.findByRole('region', { name: 'Usage' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUsage.mockResolvedValue(USAGE);
  mockGetUsageTrends.mockResolvedValue({ storage: [], objects: [], egress: [], complete: true });
  mockGetBilling.mockResolvedValue(payAsYouGoBilling());
  mockGetActivity.mockResolvedValue({ activities: [] });
  mockApiRequest.mockImplementation((path: string) => {
    if (path === '/buckets') return Promise.resolve({ buckets: [] });
    if (path === '/access-keys') return Promise.resolve({ keys: [] });
    return new Promise(() => {});
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DashboardPage — heading', () => {
  it('titles the page with the org name, under a "Dashboard" label', async () => {
    renderPage(OrgRole.Owner, { orgName: 'Any Org' });

    expect(screen.getByRole('heading', { level: 1, name: 'Any Org' })).toBeInTheDocument();
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
  });

  it('shows the heading and the new bucket button before usage arrives', () => {
    // Usage never resolves, so the page stays in its loading state.
    mockGetUsage.mockReturnValue(new Promise(() => {}));
    renderPage();

    expect(screen.getByRole('status', { name: 'Loading dashboard' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New bucket' })).toHaveAttribute(
      'href',
      '/buckets/create',
    );
  });

  it('offers a retry when usage fails instead of loading forever', async () => {
    mockGetUsage.mockRejectedValueOnce(new Error('any usage error'));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await findUsagePanel()).toBeInTheDocument();
    expect(mockGetUsage).toHaveBeenCalledTimes(2);
  });
});

describe('DashboardPage — plan and cost', () => {
  it('shows the plan beside usage to a role that holds billing.view', async () => {
    renderPage(OrgRole.Owner);

    const status = await screen.findByTestId('subscription-status');
    expect(status).toHaveAttribute('data-status', SubscriptionStatus.Active);
    expect(within(status).getByText('Pay as you go')).toBeInTheDocument();
    expect(within(status).queryByRole('link')).not.toBeInTheDocument();
  });

  it('estimates the month from the rate the org is billed on', async () => {
    mockGetUsage.mockResolvedValue({ ...USAGE, storage: { usedBytes: 2 * TB } });
    renderPage(OrgRole.Owner);

    // 2 TB at $4.99 a TB, from the price the API reported.
    expect(await screen.findByText('Estimated this month')).toBeInTheDocument();
    expect(screen.getByText('$9.98')).toBeInTheDocument();
    // Beside the tabs, not among them: every cell in the metric row switches the chart.
    const metrics = screen.getByRole('group', { name: 'Metric' });
    expect(within(metrics).queryByText('$9.98')).not.toBeInTheDocument();
    expect(within(metrics).getAllByRole('button')).toHaveLength(2);
  });

  it('withholds an estimate from an org whose price states no rate', async () => {
    mockGetBilling.mockResolvedValue(contractedBilling());
    renderPage(OrgRole.Owner);

    expect(await screen.findByText('Billed per your agreement')).toBeInTheDocument();
    expect(screen.queryByText(/^\$/)).not.toBeInTheDocument();
  });

  it('never asks for billing on behalf of a role that cannot read it', async () => {
    renderPage(OrgRole.Member);

    await findUsagePanel();
    expect(mockGetBilling).not.toHaveBeenCalled();
    expect(screen.queryByTestId('subscription-status')).not.toBeInTheDocument();
    expect(screen.queryByText('Estimated this month')).not.toBeInTheDocument();
  });

  it('drops the plan and cost when the caller loses billing.view mid-session', async () => {
    // Disabling the query does not evict what it already fetched, and the
    // mounted page is a live observer, so the plan and cost would keep
    // rendering the last answer after a demotion.
    const { client } = renderPage(OrgRole.Owner);
    expect(await screen.findByTestId('subscription-status')).toBeInTheDocument();

    // What a /me refetch after a demotion does.
    act(() => seedPermissions(client, OrgRole.Member));

    await waitFor(() =>
      expect(screen.queryByTestId('subscription-status')).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('Estimated this month')).not.toBeInTheDocument();
    // The cached response is still there — the read is what changed.
    expect(client.getQueryData(queryKeys.billing)).toBeDefined();
  });
});

describe('DashboardPage — trial caps', () => {
  it('meters usage against the default caps when the account has no overrides', async () => {
    mockGetBilling.mockResolvedValue(trialBilling());
    renderPage(OrgRole.Owner);

    expect(await screen.findByText('of 1 TB')).toBeInTheDocument();
    expect(screen.getByText('of 2 TB')).toBeInTheDocument();
  });

  it('meters usage against the caps the billing status carries', async () => {
    mockGetBilling.mockResolvedValue(
      trialBilling({ trialStorageLimitBytes: 5 * TB, trialEgressLimitBytes: 0.5 * TB }),
    );
    renderPage(OrgRole.Owner);

    expect(await screen.findByText('of 5 TB')).toBeInTheDocument();
    expect(screen.getByText('of 500 GB')).toBeInTheDocument();
    expect(screen.queryByText('of 1 TB')).not.toBeInTheDocument();
  });

  it('fills the meters when a trial cap is 0', async () => {
    mockGetBilling.mockResolvedValue(
      trialBilling({ trialStorageLimitBytes: 0, trialEgressLimitBytes: 0 }),
    );
    renderPage(OrgRole.Owner);

    expect(
      await screen.findByRole('progressbar', { name: 'Storage used of trial allowance' }),
    ).toHaveAttribute('aria-valuenow', '100');
    expect(
      screen.getByRole('progressbar', { name: 'Egress used of trial allowance' }),
    ).toHaveAttribute('aria-valuenow', '100');
  });

  it('warns, with the consequence, as trial egress nears its cap', async () => {
    mockGetBilling.mockResolvedValue(trialBilling());
    mockGetUsage.mockResolvedValue({ ...USAGE, egress: { usedBytes: 1.7 * TB } });
    renderPage(OrgRole.Owner);

    const row = await screen.findByTestId('attention-trial-egress-cap');
    expect(row).toHaveTextContent(
      'Your account will be disabled at 2 TB. Add a payment method to keep going.',
    );
    expect(within(row).getByRole('link', { name: 'Add payment method' })).toHaveAttribute(
      'href',
      '/billing',
    );
  });
});

describe('DashboardPage — needs attention', () => {
  it('shows nothing above usage for a healthy account', async () => {
    renderPage(OrgRole.Owner);

    await findUsagePanel();
    expect(screen.queryByRole('region', { name: 'Needs attention' })).not.toBeInTheDocument();
  });

  it('puts a failed payment, and the way to fix it, on the page', async () => {
    mockGetBilling.mockResolvedValue({
      subscription: { ...payAsYouGoBilling().subscription, status: SubscriptionStatus.PastDue },
    });
    renderPage(OrgRole.Owner);

    const row = await screen.findByTestId('attention-payment-failed');
    expect(within(row).getByRole('link', { name: 'Update payment' })).toHaveAttribute(
      'href',
      '/billing',
    );
    // Said once, in Needs attention, not again as a pill beside the plan.
    expect(within(await findUsagePanel()).queryByText(/payment failed/i)).not.toBeInTheDocument();
  });

  it('still shows a failed payment when usage fails to load', async () => {
    mockGetUsage.mockRejectedValue(new Error('any usage error'));
    mockGetBilling.mockResolvedValue({
      subscription: { ...payAsYouGoBilling().subscription, status: SubscriptionStatus.PastDue },
    });
    renderPage(OrgRole.Owner);

    expect(await screen.findByTestId('attention-payment-failed')).toBeInTheDocument();
  });

  it('tells an Admin who cannot manage billing to ask an owner', async () => {
    mockGetBilling.mockResolvedValue({
      subscription: { ...payAsYouGoBilling().subscription, status: SubscriptionStatus.PastDue },
    });
    renderPage(OrgRole.Admin);

    const row = await screen.findByTestId('attention-payment-failed');
    expect(row).toHaveTextContent('Ask an organization owner to update the payment method.');
    expect(within(row).queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('DashboardPage — setup', () => {
  it('greets a new org by first name and leads with the first step', async () => {
    mockGetUsage.mockResolvedValue(EMPTY_USAGE);
    renderPage(OrgRole.Owner, { name: 'Any Person' });

    expect(await screen.findByRole('heading', { name: 'Welcome, Any' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Usage' })).not.toBeInTheDocument();
  });

  it('drops the name from the greeting when the provider sent an email address', async () => {
    mockGetUsage.mockResolvedValue(EMPTY_USAGE);
    renderPage(OrgRole.Owner, { name: 'any@example.com' });

    expect(await screen.findByRole('heading', { name: 'Welcome to Fil One' })).toBeInTheDocument();
  });

  it('marks the steps already done', async () => {
    mockGetUsage.mockResolvedValue({ ...EMPTY_USAGE, buckets: { count: 1 } });
    renderPage();

    expect(await screen.findByTestId('setup-step-bucket')).toHaveAttribute('data-done', 'true');
    expect(screen.getByTestId('setup-step-key')).toHaveAttribute('data-done', 'false');
  });

  it('gives way to usage once the first object is stored', async () => {
    renderPage();

    expect(await findUsagePanel()).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-setup')).not.toBeInTheDocument();
  });

  it('asks for the first bucket once, leaving the empty cards below it quiet', async () => {
    mockGetUsage.mockResolvedValue(EMPTY_USAGE);
    renderPage();

    expect(await screen.findByText('Your buckets will appear here.')).toBeInTheDocument();
    expect(await screen.findByText('Bucket and key changes will appear here.')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Create bucket' })).toHaveLength(1);
    expect(screen.queryByText('No buckets yet')).not.toBeInTheDocument();
    expect(screen.queryByText('No activity yet')).not.toBeInTheDocument();
  });

  it('keeps the full empty state for a ReadOnly user, who has no setup card', async () => {
    mockGetUsage.mockResolvedValue(EMPTY_USAGE);
    renderPage(OrgRole.ReadOnly);

    expect(await screen.findByText('No buckets yet')).toBeInTheDocument();
    expect(screen.queryByText('Your buckets will appear here.')).not.toBeInTheDocument();
  });

  it('shows usage instead of steps to a ReadOnly user, who cannot take them', async () => {
    mockGetUsage.mockResolvedValue(EMPTY_USAGE);
    renderPage(OrgRole.ReadOnly);

    expect(await findUsagePanel()).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-setup')).not.toBeInTheDocument();
  });
});

describe('DashboardPage — buckets and connect', () => {
  it('lists the newest buckets, each linking to the bucket', async () => {
    mockApiRequest.mockImplementation((path: string) => {
      if (path === '/buckets') {
        return Promise.resolve({
          buckets: [
            {
              bucketName: 'older-bucket',
              region: 'eu-west-1',
              createdAt: '2026-01-01T00:00:00Z',
              isPublic: false,
            },
            {
              bucketName: 'newer-bucket',
              region: 'eu-west-1',
              createdAt: '2026-06-01T00:00:00Z',
              isPublic: false,
            },
          ],
        });
      }
      if (path === '/access-keys') return Promise.resolve({ keys: [] });
      return new Promise(() => {});
    });
    renderPage();

    const links = await screen.findAllByRole('link', { name: /-bucket$/ });
    expect(links.map((link) => link.textContent)).toStrictEqual(['newer-bucket', 'older-bucket']);
  });

  it('groups the bucket count by thousands', async () => {
    mockGetUsage.mockResolvedValue({ ...USAGE, buckets: { count: 1_234 } });
    renderPage();

    expect(await screen.findByText('1,234')).toBeInTheDocument();
  });

  it.each([OrgRole.Owner, OrgRole.Member])('shows %s the connect card', async (role) => {
    renderPage(role);

    expect(await screen.findByRole('heading', { name: 'Connect' })).toBeInTheDocument();
  });

  it('leaves the connect card out for ReadOnly, who holds no key permission', async () => {
    renderPage(OrgRole.ReadOnly);

    await findUsagePanel();
    expect(screen.queryByRole('heading', { name: 'Connect' })).not.toBeInTheDocument();
    expect(mockApiRequest).not.toHaveBeenCalledWith('/access-keys');
  });

  it('links the connect card to the API keys page and the setup guides', async () => {
    renderPage();

    const card = await screen.findByRole('region', { name: 'Connect' });
    expect(within(card).getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/api-keys',
    );
    expect(within(card).getByRole('link', { name: /Setup guides/ })).toBeInTheDocument();
    expect(within(card).queryByRole('link', { name: /Create API key/ })).not.toBeInTheDocument();
  });

  it('says there are no active keys rather than counting zero', async () => {
    renderPage();

    expect(await screen.findByText('No active keys')).toBeInTheDocument();
  });

  it('counts a Member’s own keys rather than the org total', async () => {
    mockApiRequest.mockImplementation((path: string) => {
      if (path === '/buckets') return Promise.resolve({ buckets: [] });
      if (path === '/access-keys') {
        return Promise.resolve({
          keys: [{ id: 'any-key', keyName: 'any-key', status: 'active', regions: [] }],
        });
      }
      return new Promise(() => {});
    });
    mockGetUsage.mockResolvedValue({ ...USAGE, accessKeys: { count: 40 } });
    renderPage(OrgRole.Member);

    expect(await screen.findByText('Your active keys: 1')).toBeInTheDocument();
    expect(screen.queryByText(/40/)).not.toBeInTheDocument();
  });
});

describe('DashboardPage — organization activity', () => {
  it.each([OrgRole.Owner, OrgRole.Admin])(
    'shows %s the feed with a link to the audit log',
    async (role) => {
      renderPage(role);

      await screen.findByRole('heading', { name: 'Organization activity' });
      expect(screen.getByRole('link', { name: 'View audit log' })).toHaveAttribute(
        'href',
        '/audit',
      );
    },
  );

  it.each([OrgRole.Member, OrgRole.ReadOnly])(
    'leaves the feed out for %s, who cannot read the audit log, and never asks for it',
    async (role) => {
      renderPage(role);

      await findUsagePanel();
      expect(
        screen.queryByRole('heading', { name: 'Organization activity' }),
      ).not.toBeInTheDocument();
      expect(mockGetActivity).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['buckets', { buckets: { count: 2 }, accessKeys: { count: 0 } }],
    ['only access keys', { buckets: { count: 0 }, accessKeys: { count: 1 } }],
  ])('says there is no recent activity for an org that has %s', async (_case, counts) => {
    mockGetUsage.mockResolvedValue({ ...USAGE, ...counts });
    renderPage();

    expect(await screen.findByText('No recent activity')).toBeInTheDocument();
  });

  it('shows a loading feed rather than an empty one while the activity loads', async () => {
    // Never settles, so the feed stays loading.
    mockGetActivity.mockReturnValue(new Promise(() => {}));
    renderPage();

    expect(
      await screen.findByRole('status', { name: 'Loading recent activity' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('No recent activity')).not.toBeInTheDocument();
  });

  it('labels a bucket created outside the console apart from one the console created', async () => {
    mockGetActivity.mockResolvedValue({
      activities: [
        {
          id: 'any-outside',
          resourceType: 'bucket',
          action: 'bucket.created',
          resourceName: 'outside-bucket',
          timestamp: new Date().toISOString(),
          createdOutsideConsole: true,
        },
        {
          id: 'any-console',
          resourceType: 'bucket',
          action: 'bucket.created',
          resourceName: 'console-bucket',
          timestamp: new Date().toISOString(),
        },
      ],
    });
    renderPage();

    expect(await screen.findByText('Created outside the console')).toBeInTheDocument();
    expect(screen.getByText('Created')).toBeInTheDocument();
  });

  it('keeps the loaded rows when a later refetch fails', async () => {
    mockGetActivity.mockResolvedValue({
      activities: [
        {
          id: 'any-event',
          resourceType: 'bucket',
          action: 'bucket.created',
          resourceName: 'any-bucket',
          timestamp: new Date().toISOString(),
        },
      ],
    });
    const { client } = renderPage();
    await screen.findByText('any-bucket');

    mockGetActivity.mockRejectedValue(new Error('any activity error'));
    const queryKey = queryKeys.activityRecent(ACTIVITY_LIMIT);
    await act(() => client.refetchQueries({ queryKey }));
    await waitFor(() => expect(client.getQueryState(queryKey)?.status).toBe('error'));
    // react-query tells the page about the failure on the next tick.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(screen.getByText('any-bucket')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load recent activity')).not.toBeInTheDocument();
  });

  it('says the activity failed to load rather than that there is none', async () => {
    mockGetActivity.mockRejectedValue(new Error('any activity error'));
    renderPage();

    expect(await screen.findByText('Failed to load recent activity')).toBeInTheDocument();
    expect(screen.queryByText('No recent activity')).not.toBeInTheDocument();
  });
});
