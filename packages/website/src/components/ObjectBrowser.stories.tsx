import { useState } from 'react';

import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';

import { S3Region, SubscriptionStatus, type S3ObjectVersion } from '@filone/shared';

import { ObjectBrowser, type ObjectBrowserProps } from './ObjectBrowser';
import { useFolderDeleteJobs } from '../lib/use-folder-delete-jobs.js';

const sampleVersions: S3ObjectVersion[] = [
  {
    key: 'README.md',
    sizeBytes: 2048,
    lastModified: '2026-04-15T10:00:00Z',
    versionId: 'v-readme-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'logo.png',
    sizeBytes: 154_321,
    lastModified: '2026-04-12T09:20:00Z',
    versionId: 'v-logo-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'images/hero.jpg',
    sizeBytes: 842_112,
    lastModified: '2026-04-10T11:45:00Z',
    versionId: 'v-hero-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'images/thumbnails/small.jpg',
    sizeBytes: 12_345,
    lastModified: '2026-04-10T11:50:00Z',
    versionId: 'v-small-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'docs/intro.md',
    sizeBytes: 5_120,
    lastModified: '2026-04-08T08:05:00Z',
    versionId: 'v-intro-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'docs/guide.md',
    sizeBytes: 22_400,
    lastModified: '2026-04-09T14:30:00Z',
    versionId: 'v-guide-1',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'archive.zip',
    sizeBytes: 10_485_760,
    lastModified: '2026-03-30T16:12:00Z',
    versionId: 'v-archive-1',
    isLatest: true,
    isDeleteMarker: false,
  },
];

const multiVersionVersions: S3ObjectVersion[] = [
  {
    key: 'report.pdf',
    sizeBytes: 524_288,
    lastModified: '2026-04-18T10:00:00Z',
    versionId: 'v-report-3',
    isLatest: true,
    isDeleteMarker: false,
  },
  {
    key: 'report.pdf',
    sizeBytes: 498_112,
    lastModified: '2026-04-15T09:00:00Z',
    versionId: 'v-report-2',
    isLatest: false,
    isDeleteMarker: false,
  },
  {
    key: 'report.pdf',
    sizeBytes: 450_000,
    lastModified: '2026-04-10T08:00:00Z',
    versionId: 'v-report-1',
    isLatest: false,
    isDeleteMarker: false,
  },
  {
    key: 'removed.txt',
    sizeBytes: 0,
    lastModified: '2026-04-17T12:00:00Z',
    versionId: 'v-removed-dm',
    isLatest: true,
    isDeleteMarker: true,
  },
  {
    key: 'removed.txt',
    sizeBytes: 1024,
    lastModified: '2026-04-12T11:00:00Z',
    versionId: 'v-removed-1',
    isLatest: false,
    isDeleteMarker: false,
  },
];

/**
 * What a delimited S3 listing of `prefix` returns for a bucket holding `bucket`:
 * the keys directly under it, and the sub-folders the deeper keys group into.
 * Lets each story describe a whole bucket and still be browsed folder by folder.
 */
function listFolder(bucket: S3ObjectVersion[], prefix: string) {
  const folders = new Set<string>();
  const versions: S3ObjectVersion[] = [];
  for (const version of bucket) {
    if (!version.key.startsWith(prefix)) continue;
    const slash = version.key.indexOf('/', prefix.length);
    if (slash === -1) versions.push(version);
    else folders.add(version.key.slice(0, slash + 1));
  }
  return { versions, folders: [...folders] };
}

function ObjectBrowserHarness(
  initial: Omit<
    ObjectBrowserProps,
    'onPrefixChange' | 'onDelete' | 'versioningEnabled' | 'region' | 'folders' | 'folderDeleteJobs'
  > & {
    versioningEnabled?: boolean;
    region?: S3Region;
  },
) {
  const [prefix, setPrefix] = useState(initial.currentPrefix);
  const region = initial.region ?? S3Region.EuWest1;
  const folderDeleteJobs = useFolderDeleteJobs({ bucketName: initial.bucketName, region });
  return (
    <ObjectBrowser
      {...initial}
      {...listFolder(initial.versions, prefix)}
      region={region}
      folderDeleteJobs={folderDeleteJobs}
      versioningEnabled={initial.versioningEnabled ?? true}
      currentPrefix={prefix}
      onPrefixChange={setPrefix}
      onDelete={() => Promise.resolve()}
    />
  );
}

const withRouter = (Story: React.ComponentType) => {
  const rootRoute = createRootRoute({ component: () => <Story /> });
  const uploadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/buckets/$bucketName/upload',
    component: () => null,
  });
  const objectsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/buckets/$bucketName/objects',
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([uploadRoute, objectsRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return <RouterProvider router={router} />;
};

const meta: Meta<typeof ObjectBrowser> = {
  title: 'Components/ObjectBrowser',
  component: ObjectBrowser,
  decorators: [withRouter],
  // Rows offer Share only on a paid plan; an unknown plan would show it disabled.
  // a11y: fails the story tests on any axe violation, so a row control nested
  // in another or a column without a header cannot come back unnoticed.
  parameters: { billingStatus: SubscriptionStatus.Active, a11y: { test: 'error' } },
};

export default meta;
type Story = StoryObj<typeof ObjectBrowser>;

export const Empty: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      canUpload={false}
    />
  ),
};

export const EmptyWithCreateKey: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      keyAction={{ kind: 'create', onCreate: () => {} }}
    />
  ),
};

export const EmptyWithExistingKeys: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      keyAction={{ kind: 'view', onView: () => {} }}
    />
  ),
};

// Every empty state the bucket page shows, side by side. Every role that may upload may
// also create keys, and the one role that may not upload may neither create nor list them,
// so an uploader always gets a key step and a read-only viewer never does.
const EMPTY_STATE_CASES: {
  label: string;
  canUpload: boolean;
  keyAction?: ObjectBrowserProps['keyAction'];
}[] = [
  {
    label: 'Upload, create a key',
    canUpload: true,
    keyAction: { kind: 'create', onCreate: () => {} },
  },
  { label: 'Upload, keys exist', canUpload: true, keyAction: { kind: 'view', onView: () => {} } },
  { label: 'Read only: no upload, no key step', canUpload: false },
];

export const AllEmptyStates: Story = {
  render: () => (
    <div className="flex flex-col gap-8">
      {EMPTY_STATE_CASES.map(({ label, canUpload, keyAction }) => (
        <div key={label}>
          <p className="text-xs font-medium uppercase tracking-wider text-zinc-400">{label}</p>
          <ObjectBrowserHarness
            bucketName="my-bucket"
            region={S3Region.EuWest1}
            versions={[]}
            currentPrefix=""
            onDownload={() => {}}
            downloading={null}
            canUpload={canUpload}
            keyAction={keyAction}
          />
        </div>
      ))}
    </div>
  ),
};

export const RootListing: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

export const InsideFolder: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix="images/"
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

export const NestedFolder: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix="images/thumbnails/"
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

export const EmptyFolderPath: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix="missing/"
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

export const Downloading: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading="archive.zip"
    />
  ),
};

export const MultipleVersions: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={multiVersionVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

export const VersioningDisabled: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      versioningEnabled={false}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

/** Passing onBulkDelete turns on the checkbox column and the selection toolbar. */
export const Selectable: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      onBulkDelete={() => Promise.resolve()}
    />
  ),
};

/**
 * A folder that spans pages. Previous and next replace page numbers, since S3
 * never says how many pages there are, and "select all" covers this page only.
 */
export const Paged: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      onBulkDelete={() => Promise.resolve()}
      paging={{
        rangeStart: 201,
        rangeEnd: 206,
        hasPrevious: true,
        hasNext: true,
        onPrevious: () => {},
        onNext: () => {},
      }}
    />
  ),
};

/** The next page is on its way: the current one stays put and both controls hold. */
export const ChangingPage: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      paging={{
        rangeStart: 1,
        rangeEnd: 6,
        hasPrevious: false,
        hasNext: true,
        onPrevious: () => {},
        onNext: () => {},
        changing: true,
      }}
    />
  ),
};

/**
 * A search that matched nothing. The line under it says how search matches, since
 * a miss at the top level often means the object sits inside a folder.
 */
export const SearchNoMatch: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      search="report"
      onSearchChange={() => {}}
    />
  ),
};

/**
 * A search whose listing failed. The error stands where the table would, and the
 * search box stays above it, so the search can be cleared or retried.
 */
export const SearchFailed: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      search="report"
      onSearchChange={() => {}}
      listingError={{ message: 'Failed to fetch', onRetry: () => {} }}
    />
  ),
};

/** The search box above a folder's listing. */
export const WithSearch: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      onBulkDelete={() => Promise.resolve()}
      search=""
      onSearchChange={() => {}}
    />
  ),
};

/** Typed text whose listing has not arrived: the unsearched rows hold, marked as loading. */
export const SearchLoading: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={sampleVersions}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
      onBulkDelete={() => Promise.resolve()}
      search="read"
      listedSearch=""
      onSearchChange={() => {}}
    />
  ),
};

export const DeleteMarker: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[
        {
          key: 'deleted-file.log',
          sizeBytes: 0,
          lastModified: '2026-04-19T09:00:00Z',
          versionId: 'v-dm-1',
          isLatest: true,
          isDeleteMarker: true,
        },
      ]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
    />
  ),
};

/**
 * Keys far longer than a row: the name truncates with an ellipsis rather than
 * pushing the size, date and actions out of the row. Hover shows the full key.
 */
export const LongNames: Story = {
  render: () => (
    <ObjectBrowserHarness
      bucketName="my-bucket"
      region={S3Region.EuWest1}
      versions={[
        {
          key: 'quarterly-financial-report-final-reviewed-by-legal-and-approved-2026-q1.pdf',
          sizeBytes: 3_481_221,
          lastModified: '2026-04-14T16:20:00Z',
          versionId: 'v-report-q1',
          isLatest: true,
          isDeleteMarker: false,
        },
        {
          key: 'a-folder-with-a-very-long-name-for-archived-customer-uploads/file.bin',
          sizeBytes: 1_024,
          lastModified: '2026-04-11T08:00:00Z',
          versionId: 'v-file-1',
          isLatest: true,
          isDeleteMarker: false,
        },
        ...sampleVersions.slice(0, 2),
      ]}
      currentPrefix=""
      onDownload={() => {}}
      downloading={null}
    />
  ),
};
