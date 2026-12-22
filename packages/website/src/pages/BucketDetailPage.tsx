import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { Tabs, TabList, Tab, TabPanels, TabPanel } from '../components/Tabs';
import { Breadcrumb } from '../components/Breadcrumb';
import { Alert } from '../components/Alert';
import { AddBucketKeyModal } from '../components/AddBucketKeyModal';
import { countObjects } from '../components/ObjectBrowser';
import { ObjectsPanel } from './BucketObjectsPanel';
import { BucketPageHeader } from './BucketPageHeader';
import type { OpenObject } from './BucketObjectDrawer';
import { useBucketTabs } from '../lib/use-bucket-tabs.js';
import { BucketAccessTab } from '../components/BucketAccessTab';
import { BucketPolicyTab } from '../components/BucketPolicyTab';
import type { S3Region } from '@filone/shared';
import { getS3Endpoint } from '@filone/shared';
import { FILONE_STAGE } from '../env';

import type {
  GetBucketResponse,
  ListAccessKeysResponse,
  BucketAnalyticsResponse,
} from '@filone/shared';
import { supportsIamMethods } from '../lib/access-model.js';
import { apiRequest } from '../lib/api.js';
import { useObjectActions } from '../lib/use-object-actions.js';
import { useHasPermission, usePermissions } from '../lib/use-permissions.js';
import { usePermittedDialog } from '../lib/use-permitted-dialog.js';
import { useKeyActionScope } from '../lib/use-key-scope.js';
import { LIST_GC_TIME, LIST_STALE_TIME, queryKeys } from '../lib/query-client.js';
import type { ObjectListingPage } from '../lib/object-listing.js';
import { removeVersionFromPage } from '../lib/object-listing.js';
import { useFolderDeleteJobs } from '../lib/use-folder-delete-jobs.js';
import { useFolderSearch } from '../lib/use-folder-search.js';
import { useObjectListing } from '../lib/use-object-listing.js';

/**
 * Object count for the tab label.
 *
 * The listing is exact and current, so it is the better source whenever it
 * covers the whole bucket: the root, on one page, with no folders. Anywhere
 * else it covers one page of one folder and analytics is the only total.
 * Analytics comes from `getBucketUsageMetrics` at a one-day interval, so it lags
 * recent uploads and deletes, and as a usage metric it does not count keys whose
 * current version is a delete marker, which the listing does.
 */
function displayObjectCount(
  analytics: BucketAnalyticsResponse | undefined,
  page: ObjectListingPage,
  coversBucket: boolean,
): number | undefined {
  return coversBucket ? countObjects(page.versions) : analytics?.objectCount;
}

/**
 * The page's four reads, grouped so the component body stays about layout. The
 * objects listing is gated on bucket metadata because the versioning flag decides
 * which listing operation to use.
 */
function useBucketQueries({
  bucketName,
  region,
  prefix,
  search,
  mayListKeys,
}: {
  bucketName: string;
  region: S3Region;
  prefix: string;
  search: string;
  mayListKeys: boolean;
}) {
  // Cached the way the list pages are (FIL-1078): stepping into a bucket, back
  // out and in again repaints from cache instead of blanking to a placeholder
  // each time. Every write to a bucket invalidates these keys, so nothing here
  // outlives the user's own edit.
  const bucketQuery = useQuery({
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
  const bucket = bucketQuery.data?.bucket ?? null;

  const objects = useObjectListing({
    bucketName,
    region,
    versioning: bucket?.versioning ?? false,
    prefix,
    search,
    enabled: bucketQuery.data !== undefined,
  });

  const analyticsQuery = useQuery({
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

  // Access keys are region-scoped, so the region is part of the filter: a key
  // from another region, even one scoped to all buckets, cannot operate on this
  // bucket. The server narrows the list to the caller's own keys unless they
  // hold `keys.manage_all`; without `keys.manage_own` it refuses the request, so
  // it is not made.
  const accessKeysQuery = useQuery({
    queryKey: queryKeys.bucketAccessKeys(bucketName, region),
    enabled: mayListKeys,
    staleTime: LIST_STALE_TIME,
    gcTime: LIST_GC_TIME,
    queryFn: () => {
      const params = new URLSearchParams({ bucket: bucketName, region });
      return apiRequest<ListAccessKeysResponse>(`/access-keys?${params.toString()}`);
    },
  });

  return {
    bucket,
    bucketQuery,
    objects,
    analyticsQuery,
    accessKeysQuery,
    // Read through the permission, not just `enabled`: react-query keeps
    // serving a disabled query's cached rows, so a mid-session downgrade would
    // leave the key metadata in the tab and its count until the page reloaded.
    accessKeys: mayListKeys ? (accessKeysQuery.data?.keys ?? []) : [],
    // A disabled query stays pending forever, which would spin the tab's
    // spinner for a role that is never going to get an answer.
    accessKeysLoading: mayListKeys && accessKeysQuery.isPending,
  };
}

function BucketErrorState({
  bucketName,
  error,
  fallback,
}: {
  bucketName: string;
  error: Error | null;
  fallback: string;
}) {
  return (
    <div className="px-5 pt-6 sm:px-8 lg:px-10 lg:pt-10">
      <Breadcrumb items={[{ label: 'Buckets', href: '/buckets' }, { label: bucketName }]} />
      <div className="mt-4" data-testid="bucket-error">
        <Alert variant="red" description={error?.message ?? fallback} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const EMPTY_PAGE: ObjectListingPage = { versions: [], folders: [] };

/**
 * What the page needs from the folder listing, worked out in one place so the
 * component stays about layout.
 */
function describeListing(objects: ReturnType<typeof useObjectListing>, currentPrefix: string) {
  const page = objects.page ?? EMPTY_PAGE;
  const { query } = objects;
  // The search the rows answered, not the one being typed or still loading,
  // since the rows are what this describes.
  const isWholeRoot = currentPrefix === '' && objects.listedSearch === '';
  return {
    page,
    // Inside a folder, past the first page, or mid-search, the bucket has
    // objects by definition: a search box only shows over objects. Rows held
    // while another listing loads, or a listing that failed, say nothing
    // about whether it is empty, so the header keeps its actions.
    hasObjects:
      !isWholeRoot ||
      !objects.isFirstPage ||
      objects.isChangingPage ||
      query.isError ||
      page.versions.length > 0 ||
      page.folders.length > 0,
    // The root, unsearched, on one page, with no folders: the listing is the whole bucket.
    coversBucket:
      isWholeRoot && objects.isFirstPage && !objects.hasNext && page.folders.length === 0,
    listingError: query.isError
      ? { message: query.error.message, onRetry: () => void query.refetch() }
      : undefined,
    paging: {
      rangeStart: objects.rangeStart,
      rangeEnd: objects.rangeEnd,
      hasPrevious: objects.hasPrevious,
      hasNext: objects.hasNext,
      onPrevious: objects.goToPreviousPage,
      onNext: objects.goToNextPage,
      changing: objects.isChangingPage,
    },
  };
}

/**
 * Lists the bucket again after a server-side deletion (emptying it, or deleting
 * folders), along with its objects' version histories and the analytics that
 * count its objects.
 */
function useRefreshAfterBulkDelete(bucketName: string, region: S3Region) {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.objects(bucketName, region) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.objectVersions(bucketName, region) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.bucketAnalytics(bucketName, region) });
  }, [queryClient, bucketName, region]);
}

/**
 * What follows a server-side deletion on this page: the refresh, and the
 * folder deletions it watches. The watching lives here rather than in the
 * object browser, which is replaced while another folder loads, so a deletion
 * still refreshes the listing when it finishes.
 */
function useBulkDeleteFollowUp(bucketName: string, region: S3Region) {
  const refreshAfterBulkDelete = useRefreshAfterBulkDelete(bucketName, region);
  const folderDeleteJobs = useFolderDeleteJobs({
    bucketName,
    region,
    onFinished: refreshAfterBulkDelete,
  });
  return { refreshAfterBulkDelete, folderDeleteJobs };
}

/**
 * Brings the listing, histories and usage up to date after one object or
 * version is deleted, from the table or the details panel alike. A deleted
 * version leaves the cached page at once, so its row does not linger until the
 * listing answers again.
 */
function useObjectDeletedRefresh(bucketName: string, region: S3Region) {
  const queryClient = useQueryClient();
  return useCallback(
    (key: string, versionId?: string) => {
      if (versionId) {
        queryClient.setQueriesData<ObjectListingPage>(
          { queryKey: queryKeys.objects(bucketName, region) },
          (old) => removeVersionFromPage(old, key, versionId),
        );
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.objects(bucketName, region) });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.objectVersions(bucketName, region),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.bucketAnalytics(bucketName, region),
      });
    },
    [queryClient, bucketName, region],
  );
}

export type BucketDetailPageProps = {
  bucketName: string;
  prefix?: string;
  region: S3Region;
  /** The object open in the details panel, from the URL. */
  openObject?: OpenObject;
};

export function BucketDetailPage({
  bucketName,
  prefix,
  region,
  openObject,
}: BucketDetailPageProps) {
  const s3Endpoint = getS3Endpoint(region, FILONE_STAGE);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const currentPrefix = prefix ?? '';
  const folderSearch = useFolderSearch(currentPrefix);
  const mayUpload = useHasPermission('objects.write');
  const mayDelete = useHasPermission('objects.delete');
  const { mayList: mayListKeys } = useKeyActionScope();
  const mayCreateKeys = useHasPermission('keys.create');
  const { isPending: permissionsLoading } = usePermissions();
  // The policy tab exists where a policy can: a region serving the `iam`
  // access model, for a role that may edit one. Reading takes the same
  // permission as editing, so the tab is absent rather than read-only.
  const isPolicyTabVisible =
    useHasPermission('buckets.policy_manage') && supportsIamMethods(region);

  const setCurrentPrefix = useCallback(
    (newPrefix: string) => {
      void navigate({
        to: '/buckets/$bucketName',
        params: { bucketName },
        search: { region, ...(newPrefix ? { prefix: newPrefix } : {}) },
        replace: true,
      });
    },
    [navigate, bucketName, region],
  );

  const {
    bucket,
    bucketQuery,
    objects,
    analyticsQuery,
    accessKeysQuery,
    accessKeys,
    accessKeysLoading,
  } = useBucketQueries({
    bucketName,
    region,
    prefix: currentPrefix,
    search: folderSearch.settledText,
    mayListKeys,
  });
  const objectsQuery = objects.query;
  const listing = describeListing(objects, currentPrefix);
  const { page } = listing;
  const analyticsData = analyticsQuery.data;

  // The Add key modal goes with the `keys.create` control inside the tab.
  const [addKeyOpen, setAddKeyOpen] = usePermittedDialog(false, mayCreateKeys);
  // Controlled so the empty bucket's View API keys button can switch tabs.
  const tabs = useBucketTabs({ hasKeysTab: mayListKeys, hasPolicyTab: isPolicyTabVisible });
  // Each tab's count, undefined until its list has answered with rows: still
  // loading, or failed before any arrived.
  const objectCount =
    objectsQuery.data === undefined
      ? undefined
      : displayObjectCount(analyticsData, page, listing.coversBucket);
  const keyCount = accessKeysLoading ? undefined : accessKeys.length;

  const { refreshAfterBulkDelete, folderDeleteJobs } = useBulkDeleteFollowUp(bucketName, region);
  const invalidateObjectsCache = useObjectDeletedRefresh(bucketName, region);

  const objectActions = useObjectActions({
    bucketName,
    region,
    onDeleted: invalidateObjectsCache,
  });

  const invalidateAccessKeysCache = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.accessKeys });
    void queryClient.invalidateQueries({ queryKey: queryKeys.usage });
  }, [queryClient]);

  // The objects query is gated on bucket metadata, so a metadata failure must be
  // surfaced here — otherwise the disabled objects query stays pending forever.
  if (bucketQuery.isError) {
    return (
      <BucketErrorState
        bucketName={bucketName}
        error={bucketQuery.error}
        fallback="Failed to load bucket"
      />
    );
  }

  return (
    <div className="px-5 pt-6 sm:px-8 lg:px-10 lg:pt-10">
      <Breadcrumb items={[{ label: 'Buckets', href: '/buckets' }, { label: bucketName }]} />

      <BucketPageHeader
        bucketName={bucketName}
        bucket={bucket}
        region={region}
        bytesUsed={analyticsData?.bytesUsed}
        objectCount={objectCount}
        totalObjectCount={analyticsData?.objectCount}
        hasObjects={listing.hasObjects}
        mayDelete={mayDelete}
        mayUpload={mayUpload}
        onEmptied={refreshAfterBulkDelete}
        onUpload={() =>
          void navigate({
            to: '/buckets/$bucketName/upload',
            params: { bucketName },
            search: { region },
          })
        }
      />

      <Tabs selectedIndex={tabs.selectedIndex} onChange={tabs.selectTabAt}>
        <TabList>
          {/* The count waits for the listing rather than counting an empty
              array: "Objects (0)" on a bucket that turns out to hold hundreds is
              a worse answer than no number yet, and it is the same rule the API
              Keys tab beside it already follows. */}
          <Tab testId="bucket-objects-tab" count={objectCount}>
            Objects
          </Tab>
          {/* Absent, not empty, for a role that cannot list keys: an "API Keys
              (0)" tab reads as an org with no keys rather than a view this
              caller does not get. */}
          {mayListKeys && (
            <Tab ref={tabs.keysTabRef} testId="bucket-keys-tab" count={keyCount}>
              API Keys
            </Tab>
          )}
          {/* Headless UI pairs tabs to panels by order, so this and its panel
              below sit behind the identical condition. */}
          {isPolicyTabVisible && <Tab testId="bucket-policy-tab">Policy</Tab>}
        </TabList>

        <TabPanels>
          <TabPanel>
            <ObjectsPanel
              loading={objectsQuery.isPending}
              listingError={listing.listingError}
              bucketName={bucketName}
              region={region}
              versions={page.versions}
              folders={page.folders}
              versioningEnabled={bucket?.versioning ?? false}
              currentPrefix={currentPrefix}
              onPrefixChange={setCurrentPrefix}
              objectActions={objectActions}
              mayUpload={mayUpload}
              mayDelete={mayDelete}
              activeAccessKeyCount={accessKeys.filter((key) => key.status !== 'expired').length}
              accessKeysLoading={accessKeysLoading}
              accessKeysFailed={accessKeysQuery.isError}
              permissionsLoading={permissionsLoading}
              mayCreateKeys={mayCreateKeys}
              onAddKeyOpenChange={setAddKeyOpen}
              onShowKeys={tabs.showKeysTab}
              paging={listing.paging}
              openObject={openObject}
              objectLockEnabled={bucket?.objectLockEnabled ?? false}
              onObjectDeleted={invalidateObjectsCache}
              search={folderSearch.text}
              listedSearch={objects.listedSearch}
              onSearchChange={folderSearch.setText}
              folderDeleteJobs={folderDeleteJobs}
              onFoldersDeleted={refreshAfterBulkDelete}
            />
          </TabPanel>

          {mayListKeys && (
            <TabPanel>
              <BucketAccessTab
                bucketName={bucketName}
                s3Endpoint={s3Endpoint}
                region={region}
                accessKeys={accessKeys}
                accessKeysLoading={accessKeysLoading}
                accessKeysError={accessKeysQuery.isError}
                accessKeysErrorMessage={accessKeysQuery.error?.message}
                onCreateOpen={() => setAddKeyOpen(true)}
              />
            </TabPanel>
          )}
          {isPolicyTabVisible && (
            <TabPanel>
              <BucketPolicyTab bucketName={bucketName} region={region} />
            </TabPanel>
          )}
        </TabPanels>
      </Tabs>

      <AddBucketKeyModal
        open={addKeyOpen}
        onClose={() => setAddKeyOpen(false)}
        bucketName={bucketName}
        region={region}
        onKeyAdded={invalidateAccessKeysCache}
      />
    </div>
  );
}
