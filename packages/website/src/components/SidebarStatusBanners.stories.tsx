import { useState } from 'react';

import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { TB_BYTES } from '@filone/shared';

import { StatusBanners, type StatusBannersProps } from './SidebarStatusBanners';

/**
 * What the sidebar says about the plan, on every page. The trial line cannot be
 * dismissed. It leaves when the trial does, or while the sidebar is collapsed.
 */

function SidebarStory(props: StatusBannersProps) {
  const [router] = useState(() => {
    const rootRoute = createRootRoute({
      component: () => (
        <div className="w-60 border border-zinc-200 bg-white">
          <StatusBanners {...props} />
        </div>
      ),
    });
    const billing = createRoute({
      getParentRoute: () => rootRoute,
      path: '/billing',
      component: () => null,
    });
    return createRouter({
      routeTree: rootRoute.addChildren([billing]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
  });
  return <RouterProvider router={router} />;
}

const meta: Meta<typeof StatusBanners> = {
  title: 'Components/SidebarStatusBanners',
  component: StatusBanners,
  render: (args) => <SidebarStory {...args} />,
  args: {
    collapsed: false,
    isTrialing: true,
    trialDays: 12,
    trialEndsLabel: undefined,
    storageUsed: 0.12 * TB_BYTES,
    storagePct: 12,
    storageLimitBytes: TB_BYTES,
    egressUsed: 0.2 * TB_BYTES,
    egressPct: 10,
    egressLimitBytes: 2 * TB_BYTES,
    limitsKnown: true,
    graceDays: null,
    graceEndsLabel: undefined,
    isPastDue: false,
    isInactive: false,
    showTestIds: false,
  },
};

export default meta;
type Story = StoryObj<typeof StatusBanners>;

export const Trial: Story = {};

export const TrialNearEgressCap: Story = {
  args: { egressUsed: 1.7 * TB_BYTES, egressPct: 85 },
};

export const TrialAtStorageCap: Story = {
  args: { storageUsed: TB_BYTES, storagePct: 100 },
};

export const PastDue: Story = {
  args: { isTrialing: false, isPastDue: true, graceDays: 6 },
};

export const NoActivePlan: Story = {
  args: { isTrialing: false, isInactive: true },
};
