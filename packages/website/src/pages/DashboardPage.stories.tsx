import { useState } from 'react';

import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import {
  OrgRole,
  PlanId,
  S3Region,
  SubscriptionStatus,
  type AccessKey,
  type BillingInfo,
  type Bucket,
  type RecentActivity,
  type UsageDataPoint,
  type UsageResponse,
} from '@filone/shared';

import { queryKeys } from '../lib/query-client';
import { seedPermissions } from '../lib/test-permissions';
import { ACTIVITY_LIMIT } from './RecentActivityFeed';
import { DashboardPage } from './DashboardPage';

/**
 * The whole dashboard, per lifecycle state and role, with every request it
 * makes answered from a seeded cache. The page chooses its layout from state ×
 * role, so these are the screens to review it by.
 */

const GB = 1_000_000_000;
const TB = 1_000 * GB;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function daysFromNow(days: number): string {
  return new Date(NOW + days * DAY).toISOString();
}

function series(values: number[]): UsageDataPoint[] {
  return values.map((value, i) => ({ date: daysFromNow(i - values.length + 1), value }));
}

const BUCKETS: Bucket[] = [
  {
    bucketName: 'media-uploads',
    region: S3Region.EuWest1,
    createdAt: daysFromNow(-2),
    isPublic: false,
  },
  {
    bucketName: 'nightly-backups',
    region: S3Region.UsEast1,
    createdAt: daysFromNow(-9),
    isPublic: false,
  },
  {
    bucketName: 'ml-training-data',
    region: S3Region.EuWest1,
    createdAt: daysFromNow(-21),
    isPublic: false,
  },
  {
    bucketName: 'logs-archive',
    region: S3Region.EuWest1,
    createdAt: daysFromNow(-40),
    isPublic: false,
  },
  {
    bucketName: 'static-site',
    region: S3Region.UsEast1,
    createdAt: daysFromNow(-62),
    isPublic: false,
  },
  {
    bucketName: 'old-exports',
    region: S3Region.EuWest1,
    createdAt: daysFromNow(-120),
    isPublic: false,
  },
];

const BUCKET_SIZES: Record<string, [number, number]> = {
  'media-uploads': [212 * GB, 48_210],
  'nightly-backups': [96 * GB, 1_204],
  'ml-training-data': [71 * GB, 920_000],
  'logs-archive': [24 * GB, 310_400],
  'static-site': [0.4 * GB, 214],
};

function key(id: string, name: string, expiresInDays: number | null): AccessKey {
  return {
    type: 'service',
    id,
    keyName: name,
    accessKeyId: `AKIA${id.toUpperCase()}`,
    createdAt: daysFromNow(-30),
    status: 'active',
    regions: [S3Region.EuWest1],
    expiresAt: expiresInDays === null ? null : daysFromNow(expiresInDays).slice(0, 10),
  };
}

const KEYS = [key('k1', 'prod-ci', 4), key('k2', 'analytics', null), key('k3', 'laptop', 60)];

const ACTIVITY: RecentActivity[] = [
  {
    id: 'a1',
    resourceType: 'key',
    action: 'key.created',
    resourceName: 'prod-ci',
    timestamp: daysFromNow(-0.01),
  },
  {
    id: 'a2',
    resourceType: 'bucket',
    action: 'bucket.created',
    resourceName: 'media-uploads',
    timestamp: daysFromNow(-2),
  },
  {
    id: 'a3',
    resourceType: 'key',
    action: 'key.rotated',
    resourceName: 'analytics',
    timestamp: daysFromNow(-3),
  },
  {
    id: 'a4',
    resourceType: 'bucket',
    action: 'bucket.deleted',
    resourceName: 'tmp-scratch',
    timestamp: daysFromNow(-5),
  },
  {
    id: 'a5',
    resourceType: 'bucket',
    action: 'bucket.created',
    resourceName: 'nightly-backups',
    timestamp: daysFromNow(-9),
  },
];

const USAGE: UsageResponse = {
  storage: { usedBytes: 404 * GB },
  egress: { usedBytes: 1.7 * TB },
  buckets: { count: BUCKETS.length },
  objects: { count: 1_280_000 },
  accessKeys: { count: KEYS.length },
};

const PAID: BillingInfo = {
  subscription: {
    planId: PlanId.PayAsYouGo,
    status: SubscriptionStatus.Active,
    planName: 'Pay as you go',
    pricePerTbCents: 599,
    monthlyMinimumCents: 0,
  },
};

const TRIAL: BillingInfo = {
  subscription: {
    planId: PlanId.FreeTrial,
    status: SubscriptionStatus.Trialing,
    trialEndsAt: daysFromNow(9),
  },
};

type Scenario = {
  role: OrgRole;
  usage: UsageResponse;
  billing?: BillingInfo;
  buckets: Bucket[];
  keys: AccessKey[];
  activity: RecentActivity[];
  name?: string;
};

function seedClient(scenario: Scenario) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryDefaults(queryKeys.me, { staleTime: Infinity });
  seedPermissions(client, scenario.role, { orgName: 'Northwind Labs', name: scenario.name });
  client.setQueryData(queryKeys.usage, scenario.usage);
  if (scenario.billing) client.setQueryData(queryKeys.billing, scenario.billing);
  client.setQueryData(queryKeys.buckets, { buckets: scenario.buckets });
  client.setQueryData(queryKeys.accessKeys, { keys: scenario.keys });
  client.setQueryData(queryKeys.activityRecent(ACTIVITY_LIMIT), { activities: scenario.activity });
  const storage = series([300, 318, 331, 352, 368, 390, 404].map((n) => n * GB));
  const egress = series([180, 260, 240, 310, 290, 360, 330].map((n) => n * GB));
  client.setQueryData(queryKeys.usageTrends('7d'), {
    storage,
    objects: [],
    egress,
    complete: true,
  });
  client.setQueryData(queryKeys.usageTrends('30d'), {
    storage: series(Array.from({ length: 30 }, (_, i) => (120 + i * 9.5) * GB)),
    objects: [],
    egress: series(Array.from({ length: 30 }, (_, i) => (40 + ((i * 37) % 120)) * GB)),
    complete: true,
  });
  for (const bucket of scenario.buckets) {
    const [bytesUsed, objectCount] = BUCKET_SIZES[bucket.bucketName] ?? [0, 0];
    client.setQueryData(queryKeys.bucketAnalytics(bucket.bucketName, bucket.region as S3Region), {
      bytesUsed,
      objectCount,
    });
  }
  return client;
}

function DashboardStory({ scenario }: { scenario: Scenario }) {
  const [client] = useState(() => seedClient(scenario));
  const [router] = useState(() => {
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <div className="min-h-screen bg-white pb-10">
            <DashboardPage />
          </div>
        </QueryClientProvider>
      ),
    });
    const stub = (path: string) =>
      createRoute({ getParentRoute: () => rootRoute, path, component: () => null });
    const routeTree = rootRoute.addChildren(
      ['/dashboard', '/buckets', '/buckets/$bucketName', '/billing', '/audit', '/api-keys'].map(
        stub,
      ),
    );
    return createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ['/dashboard'] }),
    });
  });
  return <RouterProvider router={router} />;
}

const meta: Meta<{ scenario: Scenario }> = {
  title: 'Pages/Dashboard',
  parameters: { fullBleed: true, layout: 'fullscreen' },
  render: ({ scenario }) => <DashboardStory scenario={scenario} />,
};

export default meta;
type Story = StoryObj<{ scenario: Scenario }>;

const OWNER: Scenario = {
  role: OrgRole.Owner,
  usage: USAGE,
  billing: PAID,
  buckets: BUCKETS,
  keys: KEYS,
  activity: ACTIVITY,
};

/** A trial at 85% of its egress cap: the row says what reaching it does. */
export const OwnerOnTrialNearEgressCap: Story = {
  args: { scenario: { ...OWNER, billing: TRIAL } },
};

/** A paying org with nothing wrong except one key expiring this week. */
export const OwnerPaid: Story = {
  args: { scenario: { ...OWNER, usage: { ...USAGE, egress: { usedBytes: 0.4 * TB } } } },
};

/** Nothing needs attention, so nothing sits above usage. */
export const OwnerPaidHealthy: Story = {
  args: { scenario: { ...OWNER, keys: [key('k2', 'analytics', null)] } },
};

export const PaymentFailed: Story = {
  args: {
    scenario: {
      ...OWNER,
      billing: { subscription: { ...PAID.subscription, status: SubscriptionStatus.PastDue } },
    },
  },
};

/** An Admin sees the problem but is pointed at an owner, not at Billing. */
export const PaymentFailedAsAdmin: Story = {
  args: { scenario: { ...PaymentFailed.args!.scenario!, role: OrgRole.Admin } },
};

/** No billing, no org activity; their own keys only. */
export const Member: Story = {
  args: { scenario: { ...OWNER, role: OrgRole.Member, billing: undefined, keys: [KEYS[2]] } },
};

/** Read-only: usage and buckets, and nothing to act on. */
export const ReadOnly: Story = {
  args: { scenario: { ...OWNER, role: OrgRole.ReadOnly, billing: undefined, keys: [] } },
};

/** A new org on day one, with a bucket made and nothing stored. */
export const NewOrg: Story = {
  args: {
    scenario: {
      ...OWNER,
      billing: TRIAL,
      name: 'Sam Rivera',
      usage: {
        storage: { usedBytes: 0 },
        egress: { usedBytes: 0 },
        buckets: { count: 1 },
        objects: { count: 0 },
        accessKeys: { count: 0 },
      },
      // A name with no seeded size, so the bucket reads as the empty one it is.
      buckets: [{ ...BUCKETS[0], bucketName: 'first-bucket' }],
      keys: [],
      activity: [{ ...ACTIVITY[1], resourceName: 'first-bucket' }],
    },
  },
};

/** Day zero: the org exists and nothing has been made in it yet. */
export const NewOrgEmpty: Story = {
  args: {
    scenario: {
      ...NewOrg.args!.scenario!,
      usage: { ...NewOrg.args!.scenario!.usage, buckets: { count: 0 } },
      buckets: [],
      activity: [],
    },
  },
};

export const Mobile: Story = {
  ...OwnerOnTrialNearEgressCap,
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};
