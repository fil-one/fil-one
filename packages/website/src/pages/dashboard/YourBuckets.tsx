import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArchiveIcon } from '@phosphor-icons/react/dist/ssr';

import {
  getRegionLabel,
  listBucketsUnavailableMessage,
  type Bucket,
  type ListBucketsResponse,
  type S3Region,
} from '@filone/shared';

import { Alert } from '../../components/Alert';
import { BucketStorageLine } from '../../components/BucketStorageLine';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { EmptyStateCard } from '../../components/EmptyStateCard';
import { Link as AppLink } from '../../components/Link';
import { RegionFlag } from '../../components/RegionFlag';
import { Skeleton } from '../../components/Skeleton';
import { apiRequest } from '../../lib/api.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from '../../lib/query-client.js';
import { timeAgo } from '../../lib/time.js';
import { SectionHeader } from './SectionHeader.js';

/** How many buckets the dashboard lists before pointing at the Buckets page. */
export const DASHBOARD_BUCKET_LIMIT = 5;

/**
 * Newest first. The API has no "last used" timestamp yet, so creation date is
 * the most honest proxy for what someone is working in right now.
 */
export function getRecentBuckets(buckets: readonly Bucket[]): Bucket[] {
  return [...buckets]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, DASHBOARD_BUCKET_LIMIT);
}

/**
 * The buckets a person comes to the console to open, as rows they can open,
 * rather than as a count. Shares its query with the Buckets page, so moving
 * between the two is warm in both directions.
 */
export function YourBuckets({
  totalCount,
  quiet = false,
}: {
  totalCount: number;
  /** One plain line for an empty list, while the setup card leads the page. */
  quiet?: boolean;
}) {
  const query = useQuery({
    queryKey: queryKeys.buckets,
    queryFn: () => apiRequest<ListBucketsResponse>('/buckets'),
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
  });

  return (
    <Card padding="none" className="flex flex-col">
      <SectionHeader
        title="Buckets"
        meta={totalCount > 0 ? totalCount.toLocaleString() : undefined}
        action={<AppLink href="/buckets">View all</AppLink>}
      />
      <YourBucketsBody query={query} quiet={quiet} />
    </Card>
  );
}

function YourBucketsBody({
  query,
  quiet,
}: {
  query: ReturnType<typeof useQuery<ListBucketsResponse>>;
  quiet: boolean;
}) {
  if (query.isPending) {
    return (
      <div role="status" aria-label="Loading buckets" className="flex flex-col gap-2 p-4">
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-10" />
        ))}
      </div>
    );
  }

  if (!query.data) {
    return (
      <div className="p-4">
        <Alert
          variant="red"
          description="Failed to load buckets"
          action={
            <Button variant="ghost" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  const { buckets, unavailableRegions = [] } = query.data;
  const recent = getRecentBuckets(buckets);

  return (
    <>
      {unavailableRegions.length > 0 && (
        <div className="px-4 pt-4">
          <Alert
            variant="amber"
            assertive={false}
            description={listBucketsUnavailableMessage(unavailableRegions)}
          />
        </div>
      )}
      {recent.length === 0 ? (
        // Withheld while a region is down: "none shared with you" is a claim
        // about the account, and a failed region may be holding them.
        unavailableRegions.length === 0 &&
        (quiet ? (
          <p className="px-4 py-6 text-center text-ui text-zinc-500">
            Your buckets will appear here.
          </p>
        ) : (
          <EmptyStateCard
            icon={ArchiveIcon}
            iconColor="grey"
            title="No buckets yet"
            description="Buckets in this organization appear here."
            bordered={false}
          />
        ))
      ) : (
        <ul className="divide-y divide-zinc-100">
          {recent.map((bucket) => (
            <BucketRow key={`${bucket.region}/${bucket.bucketName}`} bucket={bucket} />
          ))}
        </ul>
      )}
    </>
  );
}

function BucketRow({ bucket }: { bucket: Bucket }) {
  const region = bucket.region as S3Region;
  return (
    // The last row's corners follow the card's, or its square hover fill paints
    // over the card's rounded border. (Clipping the card instead would also clip
    // the keyboard focus ring.)
    <li className="relative flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 last:rounded-b-xl hover:bg-zinc-50">
      <RegionFlag region={region} className="shrink-0" />
      <div className="min-w-0 flex-1">
        {/* The link's box covers the row, so the whole row opens the bucket
            while there is still exactly one tab stop per row. */}
        <Link
          to="/buckets/$bucketName"
          params={{ bucketName: bucket.bucketName }}
          search={{ region }}
          title={bucket.bucketName}
          className="block truncate text-ui font-medium text-zinc-900 after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:rounded-md focus-visible:after:brand-outline"
        >
          {bucket.bucketName}
        </Link>
        {/* BucketStorageLine brings its own separator below `sm`, where the
            Buckets table folds the region into this line too; above it, this
            line supplies the one between region and size. */}
        <p className="flex min-w-0 items-center gap-1 truncate text-meta text-zinc-500">
          <span>{getRegionLabel(region)}</span>
          <span aria-hidden="true" className="hidden sm:inline">
            ·
          </span>
          <BucketStorageLine bucketName={bucket.bucketName} region={region} />
        </p>
      </div>
      <span className="shrink-0 text-meta text-zinc-500">{timeAgo(bucket.createdAt)}</span>
    </li>
  );
}
