import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useQueryClient } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';

import type { AccessKey } from '@filone/shared';
import { S3Region } from '@filone/shared';

import { ApiKeysPage } from './ApiKeysPage';
import { queryKeys } from '../lib/query-client.js';

/**
 * Seeds the queries the page reads, marked fresh so nothing refetches against
 * a server the story does not have.
 */
function Seeded({ keys, children }: { keys: AccessKey[]; children: React.ReactNode }) {
  const client = useQueryClient();
  useState(() => {
    for (const key of [queryKeys.accessKeys, queryKeys.members, queryKeys.usage]) {
      client.setQueryDefaults(key, { staleTime: Infinity });
    }
    client.setQueryData(queryKeys.accessKeys, { keys });
    client.setQueryData(queryKeys.members, { members: [] });
    client.setQueryData(queryKeys.usage, { tenantStatus: 'active' });
    return null;
  });
  return <>{children}</>;
}

function renderPage(keys: AccessKey[]) {
  const router = createRouter({
    routeTree: createRootRoute({ component: ApiKeysPage }),
    history: createMemoryHistory(),
  });
  return (
    <Seeded keys={keys}>
      <RouterProvider router={router} />
    </Seeded>
  );
}

/**
 * `count` keys, numbered so a page reads as positions. Every seventh has
 * expired and they alternate regions, so the Status and Region filters show.
 */
function manyKeys(count: number): AccessKey[] {
  return Array.from({ length: count }, (_, index) => {
    const number = String(index + 1).padStart(3, '0');
    return {
      id: `key-${number}`,
      type: 'service',
      keyName: `Service key ${number}`,
      accessKeyId: `ACCESS_KEY_${number}EXAMPLE`,
      createdAt: '2026-01-15T10:00:00Z',
      status: index % 7 === 6 ? 'expired' : 'active',
      permissions: ['read', 'write', 'list'],
      bucketScope: 'all',
      regions: [index % 2 === 0 ? S3Region.EuWest1 : S3Region.UsEast1],
    };
  });
}

const meta: Meta = {
  title: 'Pages/ApiKeysPage',
  // Full bleed, so the page's own padding is the only padding, as in the app.
  parameters: { layout: 'fullscreen', fullBleed: true },
};

export default meta;
type Story = StoryObj;

/**
 * More keys than one page holds: 50 to a page, with the total beside the
 * pager. A search or filter opens on page 1, and selection covers this page.
 */
export const ManyKeys: Story = {
  render: () => renderPage(manyKeys(120)),
};

/** Few enough for one page: no pager, and the selection wording stays plain. */
export const OnePage: Story = {
  render: () => renderPage(manyKeys(8)),
};
