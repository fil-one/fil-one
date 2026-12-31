import { useQuery } from '@tanstack/react-query';

import type { ListBucketsResponse, S3Region } from '@filone/shared';

import { apiRequest } from './api.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from './query-client.js';

/**
 * When a bucket was created, read from the bucket list, because a read of one
 * bucket carries no creation date (see `BucketDetails`). Shares the Buckets
 * page's cached list, so opening a bucket from there asks for nothing new.
 *
 * Undefined while the list loads, when it fails, and when the bucket is missing
 * from it, as every bucket in a region that did not answer is.
 */
export function useBucketCreationDate(
  bucketName: string,
  region: S3Region,
  { enabled }: { enabled: boolean },
): string | undefined {
  const { data } = useQuery({
    queryKey: queryKeys.buckets,
    queryFn: () => apiRequest<ListBucketsResponse>('/buckets'),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    enabled,
  });
  return data?.buckets.find(
    (bucket) => bucket.bucketName === bucketName && bucket.region === region,
  )?.createdAt;
}
