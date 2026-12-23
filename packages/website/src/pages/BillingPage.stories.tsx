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
  SubscriptionStatus,
  TB_BYTES,
  type BillingInfo,
  type Invoice,
  type Subscription,
} from '@filone/shared';

import { queryKeys } from '../lib/query-client';
import { seedPermissions } from '../lib/test-permissions';
import { hasInvoiceHistory } from '../lib/use-billing';
import { BillingPage } from './BillingPage';

/**
 * The whole Billing page, once per subscription status it branches on. Every
 * read is answered from a seeded cache, so nothing here reaches a server.
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

function daysFromNow(days: number): string {
  return new Date(NOW + days * DAY).toISOString();
}

const PAY_AS_YOU_GO: Omit<Subscription, 'status'> = {
  planId: PlanId.PayAsYouGo,
  planName: 'Pay as you go',
  pricePerTbCents: 499,
  monthlyMinimumCents: 499,
  currentPeriodStart: daysFromNow(-12),
  currentPeriodEnd: daysFromNow(18),
};

const CARD = { id: 'pm_1', last4: '4242', brand: 'visa', expMonth: 7, expYear: 2031 };

const INVOICES: Invoice[] = [
  {
    id: 'in_2',
    amountDueInCents: 2_096,
    status: 'paid',
    createdAt: daysFromNow(-12),
    invoicePdfUrl: 'https://example.com/in_2.pdf',
  },
  {
    id: 'in_1',
    amountDueInCents: 1_547,
    status: 'paid',
    createdAt: daysFromNow(-42),
    invoicePdfUrl: 'https://example.com/in_1.pdf',
  },
];

type Scenario = { billing: BillingInfo; role?: OrgRole; invoices?: Invoice[] };

function seedClient({ billing, role = OrgRole.Owner, invoices = INVOICES }: Scenario) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryDefaults(queryKeys.me, { staleTime: Infinity });
  seedPermissions(client, role, { orgName: 'Northwind Labs' });
  client.setQueryData(queryKeys.billing, billing);
  client.setQueryData(queryKeys.usage, {
    storage: { usedBytes: 0.42 * TB_BYTES },
    egress: { usedBytes: 0.31 * TB_BYTES },
    buckets: { count: 4 },
    objects: { count: 128_000 },
    accessKeys: { count: 2 },
  });
  if (hasInvoiceHistory(billing.subscription.status)) {
    client.setQueryData(queryKeys.invoices, { invoices });
  }
  return client;
}

function BillingStory({ scenario }: { scenario: Scenario }) {
  const [client] = useState(() => seedClient(scenario));
  const [router] = useState(() => {
    const rootRoute = createRootRoute({
      component: () => (
        <QueryClientProvider client={client}>
          <div className="min-h-screen bg-white pb-10">
            <BillingPage />
          </div>
        </QueryClientProvider>
      ),
    });
    const routes = ['/billing', '/support'].map((path) =>
      createRoute({ getParentRoute: () => rootRoute, path, component: () => null }),
    );
    return createRouter({
      routeTree: rootRoute.addChildren(routes),
      history: createMemoryHistory({ initialEntries: ['/billing'] }),
    });
  });
  return <RouterProvider router={router} />;
}

const meta: Meta<{ scenario: Scenario }> = {
  title: 'Pages/Billing',
  parameters: { fullBleed: true, layout: 'fullscreen' },
  render: ({ scenario }) => <BillingStory scenario={scenario} />,
};

export default meta;
type Story = StoryObj<{ scenario: Scenario }>;

function paying(status: SubscriptionStatus, overrides: Partial<Subscription> = {}): BillingInfo {
  return { subscription: { ...PAY_AS_YOU_GO, status, ...overrides }, paymentMethod: CARD };
}

/** No card is needed yet, so there is no payment card and no invoice list. */
export const Trialing: Story = {
  args: {
    scenario: {
      billing: {
        subscription: {
          planId: PlanId.FreeTrial,
          status: SubscriptionStatus.Trialing,
          trialEndsAt: daysFromNow(9),
        },
      },
    },
  },
};

export const Active: Story = {
  args: { scenario: { billing: paying(SubscriptionStatus.Active) } },
};

export const PastDue: Story = {
  args: {
    scenario: {
      billing: paying(SubscriptionStatus.PastDue),
      invoices: [{ ...INVOICES[0], status: 'open' }, INVOICES[1]],
    },
  },
};

/** An Admin can read billing but not change it, so the banner names who can. */
export const PastDueAsAdmin: Story = {
  args: { scenario: { ...PastDue.args!.scenario!, role: OrgRole.Admin } },
};

/** The org can read its data but not write until it has a plan again. */
export const GracePeriod: Story = {
  args: {
    scenario: {
      billing: paying(SubscriptionStatus.GracePeriod, { gracePeriodEndsAt: daysFromNow(20) }),
    },
  },
};

export const Canceled: Story = {
  args: {
    scenario: {
      billing: paying(SubscriptionStatus.Canceled, { canceledAt: daysFromNow(-3) }),
    },
  },
};

/** An org that has never had a plan or a trial. */
export const Inactive: Story = {
  args: {
    scenario: {
      billing: {
        subscription: { planId: PlanId.PayAsYouGo, status: SubscriptionStatus.Inactive },
      },
    },
  },
};

export const Mobile: Story = {
  ...PastDue,
  parameters: { viewport: { defaultViewport: 'mobile1' } },
};
