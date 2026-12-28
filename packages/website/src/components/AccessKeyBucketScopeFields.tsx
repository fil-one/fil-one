import { useQuery } from '@tanstack/react-query';

import { SpinnerIcon } from '@phosphor-icons/react/dist/ssr';
import type { AccessKeyBucketScope, ListBucketsResponse, S3Region } from '@filone/shared';
import { listBucketsUnavailableMessage } from '@filone/shared';

import { apiRequest } from '../lib/api.js';
import { Checkbox } from './Checkbox.js';
import { Icon } from './Icon.js';
import { RadioOption } from './RadioOption.js';
import { queryKeys } from '../lib/query-client.js';

type AccessKeyBucketScopeFieldsProps = {
  bucketScope: AccessKeyBucketScope;
  onBucketScopeChange: (scope: AccessKeyBucketScope) => void;
  selectedBuckets: string[];
  onSelectedBucketsChange: (buckets: string[]) => void;
  /** Always show this bucket in the list even when unchecked (e.g. the bucket being created). */
  pinnedBucket?: string;
  /** Filter the picker list to buckets in this region. */
  region: S3Region;
};

export function AccessKeyBucketScopeFields({
  bucketScope,
  onBucketScopeChange,
  selectedBuckets,
  onSelectedBucketsChange,
  pinnedBucket,
  region,
}: AccessKeyBucketScopeFieldsProps) {
  const { data, isPending, isError, error } = useQuery({
    queryKey: queryKeys.buckets,
    queryFn: () => apiRequest<ListBucketsResponse>('/buckets'),
    enabled: bucketScope === 'specific',
  });
  // TODO: forward `region` to the `/buckets` API endpoint so filtering happens
  // on the backend, once the buckets API supports per-bucket region metadata.
  // https://linear.app/filecoin-foundation/issue/FIL-324/move-filtering-bucket-regions-to-backend
  const buckets = (data?.buckets ?? [])
    .filter((b) => !region || b.region === region)
    .map((b) => b.bucketName);
  const loading = isPending && bucketScope === 'specific';
  // Only the selected region matters: buckets from other regions are filtered out above.
  const regionUnavailable = (data?.unavailableRegions ?? []).includes(region);
  const ready = !loading && !isError;
  // Pinned and already-selected buckets stay listed whatever the region returned, so a
  // degraded region cannot drop a key's scope mid-edit.
  const visibleBuckets = [
    ...new Set([...(pinnedBucket ? [pinnedBucket] : []), ...selectedBuckets, ...buckets]),
  ];

  function toggleBucket(name: string) {
    if (selectedBuckets.includes(name)) {
      onSelectedBucketsChange(selectedBuckets.filter((b) => b !== name));
    } else {
      onSelectedBucketsChange([...selectedBuckets, name]);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {/* Scope radio buttons */}
      <div className="flex gap-2">
        {(['all', 'specific'] as const).map((scope) => (
          <RadioOption
            key={scope}
            name="bucket-scope"
            value={scope}
            checked={bucketScope === scope}
            onChange={() => onBucketScopeChange(scope)}
          >
            {scope === 'all' ? 'All buckets' : 'Specific buckets'}
          </RadioOption>
        ))}
      </div>

      {/* Bucket checklist (only when "specific" is selected) */}
      {bucketScope === 'specific' && (
        <div className="rounded-lg border border-zinc-200 bg-white px-4 py-3">
          {loading && (
            <div className="flex items-center justify-center py-4" role="status">
              <span className="text-brand-700 animate-spin">
                <Icon component={SpinnerIcon} size={20} />
              </span>
              <span className="sr-only">Loading buckets</span>
            </div>
          )}

          {isError && (
            <p className="text-sm text-error-accent">
              {error?.message ?? 'Failed to load buckets'}
            </p>
          )}

          {/* Warn rather than gate: the checklist below still renders, so a degraded region
              leaves an in-progress key's scope intact. */}
          {ready && regionUnavailable && (
            <p className="text-sm text-warning-foreground">
              {listBucketsUnavailableMessage([region])}
            </p>
          )}

          {ready && !regionUnavailable && visibleBuckets.length === 0 && (
            <p className="text-sm text-zinc-500">No buckets found.</p>
          )}

          {ready && visibleBuckets.length > 0 && (
            <div className="flex flex-col space-y-1.5">
              {visibleBuckets.map((name) => (
                <label key={name} className="flex cursor-pointer items-center gap-2.5 py-1">
                  <Checkbox
                    aria-label={name}
                    checked={selectedBuckets.includes(name)}
                    onChange={() => toggleBucket(name)}
                  />
                  <span className="min-w-0 text-xs font-normal break-all text-zinc-900">
                    {name}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
