import { queryOptions, type QueryClient } from '@tanstack/react-query';

import type {
  BucketAnalyticsResponse,
  GetBucketResponse,
  ListAccessKeysResponse,
  S3Region,
} from '@filone/shared';

import { apiRequest } from './api.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from './query-client.js';
import { getPageQueryOptions } from './use-object-listing.js';

// The bucket page's own reads, defined once here so that Create bucket can fill the cache
// the page reads from. A prefetch under a different key or fetch would miss that cache
// without any error, and the page would load everything again.
//
// Cached the way the list pages are (FIL-1078): stepping into a bucket, back out and in
// again repaints from cache instead of blanking to a placeholder each time. Deleting a
// bucket leaves its entries behind, so a new bucket of the same name must replace them.

/**
 * The bucket's settings. The object page reads them too: a shared link or a reload lands
 * there cold, and Object Lock decides whether the object can hold a retention period at all.
 */
export function getBucketQueryOptions(bucketName: string, region: S3Region) {
  return queryOptions({
    queryKey: queryKeys.bucket(bucketName, region),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    queryFn: () => {
      const params = new URLSearchParams({ region });
      return apiRequest<GetBucketResponse>(
        `/buckets/${encodeURIComponent(bucketName)}?${params.toString()}`,
      );
    },
  });
}

export function getBucketAnalyticsQueryOptions(bucketName: string, region: S3Region) {
  return queryOptions({
    queryKey: queryKeys.bucketAnalytics(bucketName, region),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    queryFn: () => {
      const params = new URLSearchParams({ region });
      return apiRequest<BucketAnalyticsResponse>(
        `/buckets/${encodeURIComponent(bucketName)}/analytics?${params.toString()}`,
      );
    },
  });
}

/**
 * The keys that reach a bucket. Access keys are region-scoped, so the region is part of the
 * filter: a key from another region, even one scoped to all buckets, cannot operate on this
 * bucket. The server narrows the list to the caller's own keys unless they hold
 * `keys.manage_all`; without `keys.manage_own` it refuses the request, so callers run it
 * only for a role that may list keys.
 */
export function getBucketAccessKeysQueryOptions(bucketName: string, region: S3Region) {
  return queryOptions({
    queryKey: queryKeys.bucketAccessKeys(bucketName, region),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    queryFn: () => {
      const params = new URLSearchParams({ bucket: bucketName, region });
      return apiRequest<ListAccessKeysResponse>(`/access-keys?${params.toString()}`);
    },
  });
}

/**
 * Loads what the bucket page shows first, for a bucket created a moment ago, so the page
 * opens complete rather than on placeholders. A new bucket holds nothing, so its object
 * listing and usage are written as empty without asking; its details and the keys that
 * reach it are fetched together. Never rejects: a fetch that fails is left to the page,
 * which loads it again and shows its own error.
 */
export async function prefetchNewBucketPage(
  queryClient: QueryClient,
  {
    bucketName,
    region,
    versioning,
    mayListKeys,
  }: { bucketName: string; region: S3Region; versioning: boolean; mayListKeys: boolean },
): Promise<void> {
  queryClient.setQueryData(getBucketAnalyticsQueryOptions(bucketName, region).queryKey, {
    objectCount: 0,
    bytesUsed: 0,
  });
  // The page opens on the bucket's root with no search, which is the first page listed
  queryClient.setQueryData(
    getPageQueryOptions({ bucketName, region, versioning, prefix: '', search: '' }).queryKey,
    { versions: [], folders: [] },
  );
  // A cached entry under a name created a moment ago can only belong to a bucket deleted
  // earlier under the same name, so both are fetched even when that entry still reads fresh.
  await Promise.all([
    queryClient.prefetchQuery({ ...getBucketQueryOptions(bucketName, region), staleTime: 0 }),
    mayListKeys &&
      queryClient.prefetchQuery({
        ...getBucketAccessKeysQueryOptions(bucketName, region),
        staleTime: 0,
      }),
  ]);
}
