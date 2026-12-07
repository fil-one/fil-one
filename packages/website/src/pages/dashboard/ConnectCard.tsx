import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PlusIcon } from '@phosphor-icons/react/dist/ssr';

import {
  DOCS_URL,
  getRegionLabel,
  getS3Endpoint,
  type ListAccessKeysResponse,
  type S3Region,
} from '@filone/shared';

import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { CopyableField } from '../../components/CopyableField';
import { Link as AppLink } from '../../components/Link';
import { RegionFlag } from '../../components/RegionFlag';
import { FILONE_STAGE } from '../../env.js';
import { apiRequest } from '../../lib/api.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from '../../lib/query-client.js';
import { useAvailableRegions } from '../../lib/use-available-regions.js';
import { useHasPermission } from '../../lib/use-permissions.js';
import { SectionHeader } from './SectionHeader.js';
import { SegmentedControl } from './SegmentedControl.js';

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
/**
 * The place in a region's label ("Europe (France)" gives "France"), for the
 * region picker on a phone, where three full labels do not fit beside their
 * flags. Falls back to the full label when there is no place to take.
 */
export function getRegionShortLabel(region: S3Region): string {
  const label = getRegionLabel(region);
  return /\(([^)]+)\)/.exec(label)?.[1] ?? label;
}

export function ConnectCard() {
  const regions = useAvailableRegions();
  const [region, setRegion] = useState<S3Region>(regions[0]);
  const mayCreateKeys = useHasPermission('keys.create');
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
    <Card padding="none">
      <SectionHeader
        title="Connect"
        meta={keysLabel}
        action={
          <>
            <AppLink href={DOCS_URL}>Docs</AppLink>
            {mayCreateKeys && (
              <Button variant="ghost" size="sm" icon={PlusIcon} href="/api-keys/create">
                Create API key
              </Button>
            )}
          </>
        }
      />
      <div className="flex flex-col gap-3 p-4">
        {regions.length > 1 && (
          <div className="flex">
            <SegmentedControl
              label="Region"
              value={region}
              onChange={setRegion}
              options={regions.map((option) => ({
                value: option,
                label: getRegionLabel(option),
                shortLabel: getRegionShortLabel(option),
                leading: <RegionFlag region={option} />,
              }))}
            />
          </div>
        )}
        <CopyableField label="S3 endpoint" value={getS3Endpoint(region, FILONE_STAGE)} />
        <CopyableField label="Region" value={region} />
      </div>
    </Card>
  );
}
