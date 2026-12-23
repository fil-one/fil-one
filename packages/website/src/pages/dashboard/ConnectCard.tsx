import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import {
  DOCS_URL,
  getS3Endpoint,
  type ListAccessKeysResponse,
  type S3Region,
} from '@filone/shared';

import { Card } from '../../components/Card';
import { CopyableField } from '../../components/CopyableField';
import { Link as AppLink } from '../../components/Link';
import { RegionSelect } from '../../components/RegionSelect';
import { FILONE_STAGE } from '../../env.js';
import { apiRequest } from '../../lib/api.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from '../../lib/query-client.js';
import { useAvailableRegions } from '../../lib/use-available-regions.js';
import { useHasPermission } from '../../lib/use-permissions.js';
import { SectionHeader } from './SectionHeader.js';

/**
 * The keys this caller can see. The server scopes `/access-keys` by role: an
 * Owner or Admin gets the whole org's, a Member only their own. So the count
 * below is "your keys" for a Member without the console deciding anything,
 * which fixes the old org-wide total leaking to roles that cannot list it.
 */
export function useVisibleAccessKeys({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: queryKeys.accessKeys,
    queryFn: () => apiRequest<ListAccessKeysResponse>('/access-keys'),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    enabled,
  });
}

/**
 * What a developer needs to reconnect a client: the endpoint for a region,
 * copyable, and a way to get a key. Hidden for a role that holds no key
 * permission, since every action here would be refused.
 */
export function ConnectCard() {
  const regions = useAvailableRegions();
  const [region, setRegion] = useState<S3Region>(regions[0]);
  const mayListAllKeys = useHasPermission('keys.manage_all');
  const keysQuery = useVisibleAccessKeys({ enabled: true });

  const activeKeys = keysQuery.data?.keys.filter((key) => key.status === 'active').length;
  const keysLabel =
    activeKeys === undefined
      ? undefined
      : activeKeys === 0
        ? 'No active keys'
        : mayListAllKeys
          ? `${activeKeys.toLocaleString()} active ${activeKeys === 1 ? 'key' : 'keys'}`
          : `Your active keys: ${activeKeys.toLocaleString()}`;

  return (
    <Card padding="none" role="region" aria-labelledby="connect-heading">
      <SectionHeader
        id="connect-heading"
        title="Connect"
        meta={keysLabel}
        action={<AppLink href="/api-keys">View all</AppLink>}
      />
      <div className="flex flex-col gap-3 p-4">
        {/* A dropdown, not tabs: the region list will grow past what a row of
            tabs can hold. It shows the region code too, so that field stays
            only for copying. */}
        <div className="flex items-center gap-2">
          <label htmlFor="connect-region" className="w-24 shrink-0 text-xs text-zinc-500">
            Region
          </label>
          <RegionSelect
            id="connect-region"
            value={region}
            onChange={setRegion}
            size="sm"
            className="max-w-80"
          />
        </div>
        <CopyableField label="S3 endpoint" value={getS3Endpoint(region, FILONE_STAGE)} />
        <CopyableField label="Region code" value={region} />
      </div>
      {/* Docs sit where the question comes up: after the values, for someone
          wiring them into a client for the first time. */}
      <p className="border-t border-zinc-200 px-4 py-3 text-meta text-zinc-500">
        Works with any S3-compatible client or SDK.{' '}
        <AppLink href={DOCS_URL} className="text-meta">
          Setup guides
        </AppLink>
      </p>
    </Card>
  );
}
