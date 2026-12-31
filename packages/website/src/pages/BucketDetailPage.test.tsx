import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  BulkDeleteJobStatus,
  OrgRole,
  POLICY_VERSION,
  PlanId,
  S3Region,
  SubscriptionStatus,
  buildStatement,
  getS3Endpoint,
  type ListBucketsResponse,
  type ListObjectsResponse,
} from '@filone/shared';

import { seedPermissions } from '../lib/test-permissions.js';
import { queryKeys } from '../lib/query-client.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';
import { FILONE_STAGE } from '../env.js';
import { formatDate } from '../lib/time.js';

// ---------------------------------------------------------------------------
// Mocks — the network boundary, the router, and the two modules the object
// browser reaches the network through (presigning and S3 XML parsing). The
// browser itself renders for real: which of its controls a role gets is what
// half of this file is about.
// ---------------------------------------------------------------------------

const mockApiRequest = vi.fn();
const mockSendApiRequest = vi.fn();

/** The single object the listing returns; hoisted so a mock factory can name it. */
const { OBJECT_KEY } = vi.hoisted(() => ({ OBJECT_KEY: 'README.md' }));

vi.mock('../lib/api.js', async () => ({
  ...(await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js')),
  apiRequest: (...a: unknown[]) => mockApiRequest(...a),
  // Each row's Share control reads the plan; a never-settling read leaves it at
  // its "not known yet" state, which is not what these tests are about.
  getBilling: () => mockGetBilling(),
  // Permissions come seeded; only the test about loading them leaves /me to this.
  getMe: () => mockGetMe(),
  // The policy client reads the ETag header, so it sends through sendApiRequest
  // and gets a Response back.
  sendApiRequest: (...a: unknown[]) => mockSendApiRequest(...a),
}));

const mockGetBilling = vi.fn(() => new Promise(() => {}));
const mockGetMe = vi.fn(() => new Promise(() => {}));

// One object by default, so the table renders a row with its per-row controls
// and the header actions the empty bucket would otherwise hide from everybody.
const ONE_OBJECT_LISTING: ListObjectsResponse = {
  objects: [{ key: OBJECT_KEY, sizeBytes: 12, lastModified: '2026-01-01T00:00:00Z' }],
  commonPrefixes: [],
  isTruncated: false,
};
const mockParseListObjects = vi.fn<() => ListObjectsResponse>(() => ONE_OBJECT_LISTING);

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { back: vi.fn() } }),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock('../lib/use-object-actions.js', () => ({
  useObjectActions: () => ({
    deleteObject: vi.fn(),
    deleteObjects: vi.fn(),
    downloadObject: vi.fn(),
    generatePresignedUrl: vi.fn(),
    generatingUrl: false,
    deleting: null,
    downloading: null,
  }),
}));

// The Add key modal reports whether the page asked it to open, which is what
// the permission gate on its state decides. Its own body is a form this file is
// not about.
vi.mock('../components/AddBucketKeyModal', () => ({
  AddBucketKeyModal: ({ open }: { open: boolean }) =>
    open ? <div data-testid="add-bucket-key-modal" /> : null,
}));

// The policy tab exists only on a region serving the `iam` access model; the
// suite about it flips this on, every other suite runs against `service-keys`.
const mockSupportsIamMethods = vi.fn(() => false);
vi.mock('../lib/access-model.js', () => ({ supportsIamMethods: () => mockSupportsIamMethods() }));

vi.mock('../lib/use-presign.js', () => ({
  batchPresign: () => Promise.resolve({ items: [{ url: 'https://s3.test/list', method: 'GET' }] }),
}));

// Sends each listing request; a test that needs one held in flight swaps this.
const sendListing = () => Promise.resolve({ text: () => Promise.resolve('<ListBucketResult/>') });
const mockExecutePresignedUrl = vi.fn(sendListing);

vi.mock('../lib/aurora-s3.js', async () => ({
  // The details panel tells a missing object apart by this error's class
  S3RequestError: (
    await vi.importActual<typeof import('../lib/aurora-s3.js')>('../lib/aurora-s3.js')
  ).S3RequestError,
  executePresignedUrl: () => mockExecutePresignedUrl(),
  parseListObjectVersionsResponse: () => ({ versions: [], commonPrefixes: [], isTruncated: false }),
  parseListObjectsResponse: () => mockParseListObjects(),
}));

import { BucketDetailPage } from './BucketDetailPage.js';
import type { OpenObject } from './BucketObjectDrawer.js';

const USER_1 = '00000000-0000-0000-0000-000000000001';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BUCKET = 'my-bucket';
const REGION = S3Region.EuWest1;

const ACCESS_KEY = {
  id: 'key-1',
  type: 'service',
  keyName: 'ci key',
  accessKeyId: 'AKIAOWN',
  createdAt: '2026-01-01T00:00:00Z',
  status: 'active',
  permissions: ['read'],
  bucketScope: 'all',
  region: REGION,
  expiresAt: null,
  createdBy: USER_1,
};

const grantAllActionsToUser1 = {
  policy: {
    Version: POLICY_VERSION,
    Statement: [
      buildStatement({
        bucketName: 'photos',
        principal: ['user-1'],
        actions: ['s3:*'],
        sid: 'team',
      }),
    ],
  },
};

/** The keys that reach the bucket; one by default. */
const mockBucketKeys = vi.fn(() => [ACCESS_KEY]);

/** Every bucket the caller may see; none by default. */
const mockBucketList = vi.fn((): Promise<ListBucketsResponse> => Promise.resolve({ buckets: [] }));

/** Route each of the page's reads by its path; the object listing is stubbed out. */
function respond(path: string): Promise<unknown> {
  if (path === '/buckets') return mockBucketList();
  if (path.startsWith('/access-keys')) return Promise.resolve({ keys: mockBucketKeys() });
  if (path.includes('/policy')) return Promise.resolve(grantAllActionsToUser1);
  if (path.startsWith('/org/members')) return Promise.resolve({ members: [] });
  if (path.includes('/analytics')) {
    return Promise.resolve({ objectCount: 0, bytesUsed: 0 });
  }
  return Promise.resolve({
    bucket: { bucketName: BUCKET, region: REGION, createdAt: '2026-01-01T00:00:00Z' },
  });
}

function renderPage(
  role: OrgRole = OrgRole.Owner,
  {
    arePermissionsKnown = true,
    openObject,
  }: { arePermissionsKnown?: boolean; openObject?: OpenObject } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (arePermissionsKnown) seedPermissions(client, role);
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <BucketDetailPage bucketName={BUCKET} region={REGION} openObject={openObject} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSupportsIamMethods.mockReturnValue(false);
  mockParseListObjects.mockReturnValue(ONE_OBJECT_LISTING);
  mockExecutePresignedUrl.mockImplementation(sendListing);
  mockBucketKeys.mockReturnValue([ACCESS_KEY]);
  mockBucketList.mockResolvedValue({ buckets: [] });
  mockApiRequest.mockImplementation((path: string) => respond(path));
  mockSendApiRequest.mockImplementation(
    async (path: string) =>
      new Response(JSON.stringify(await respond(path)), { headers: { ETag: '"v1"' } }),
  );
});

describe('BucketDetailPage — the policy tab', () => {
  it.each([OrgRole.Owner, OrgRole.Admin])(
    'shows the Policy tab to %s on an iam region',
    async (role) => {
      mockSupportsIamMethods.mockReturnValue(true);
      renderPage(role);

      expect(await screen.findByTestId('bucket-policy-tab')).toBeInTheDocument();
    },
  );

  it("renders the bucket's policy in the Policy tab", async () => {
    mockSupportsIamMethods.mockReturnValue(true);
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByTestId('bucket-policy-tab'));

    expect(await screen.findByText('team')).toBeInTheDocument();
  });

  it.each([OrgRole.Member, OrgRole.ReadOnly])('hides the Policy tab from %s', async (role) => {
    mockSupportsIamMethods.mockReturnValue(true);
    renderPage(role);

    await screen.findByTestId('bucket-objects-tab');
    expect(screen.queryByTestId('bucket-policy-tab')).not.toBeInTheDocument();
  });

  it('hides the Policy tab on a service-keys region even from an Owner', async () => {
    renderPage(OrgRole.Owner);

    await screen.findByTestId('bucket-objects-tab');
    expect(screen.queryByTestId('bucket-policy-tab')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BucketDetailPage — the API keys tab', () => {
  it('shows the tab and its count to a role that may list keys', async () => {
    renderPage(OrgRole.Owner);

    // The tab mounts with the rest of the shell, before the keys land, so the
    // count is what to wait on rather than the tab itself.
    await waitFor(() =>
      expect(screen.getByTestId('bucket-keys-tab')).toHaveTextContent('API Keys1'),
    );
  });

  it('shows the keys once Try again succeeds after a failed load', async () => {
    let failing = true;
    mockApiRequest.mockImplementation((path: string) =>
      failing && path.startsWith('/access-keys')
        ? Promise.reject(new Error('any keys failure'))
        : respond(path),
    );
    renderPage(OrgRole.Owner);
    fireEvent.click(await screen.findByTestId('bucket-keys-tab'));
    const tryAgain = await screen.findByRole('button', { name: 'Try again' });
    failing = false;

    fireEvent.click(tryAgain);

    expect(await screen.findByTestId('access-key-row')).toHaveTextContent('ci key');
  });

  it('is absent for a role without keys.manage_own, and no request is made', async () => {
    renderPage(OrgRole.ReadOnly);

    await screen.findByTestId('bucket-objects-tab');
    expect(screen.queryByTestId('bucket-keys-tab')).not.toBeInTheDocument();
    const paths = mockApiRequest.mock.calls.map((call) => String(call[0]));
    expect(paths.filter((path) => path.startsWith('/access-keys'))).toHaveLength(0);
  });

  // The modal is a sibling of the tabs, so removing the tab leaves it on
  // screen: an open Add key form is state the caller chose before the
  // demotion, and its submit is the `keys.create` request the hidden Add key
  // button exists to avoid.
  it('closes an open Add key modal when the caller loses keys.create', async () => {
    const { client } = renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByTestId('bucket-keys-tab'));
    fireEvent.click(await screen.findByRole('button', { name: 'Add key' }));
    expect(await screen.findByTestId('add-bucket-key-modal')).toBeInTheDocument();

    // What a /me refetch after a demotion does.
    act(() => seedPermissions(client, OrgRole.ReadOnly));

    await waitFor(() =>
      expect(screen.queryByTestId('add-bucket-key-modal')).not.toBeInTheDocument(),
    );
  });

  it('drops the tab and its rows when the caller loses keys.manage_own mid-session', async () => {
    // Disabling the query does not evict what it already fetched, and the
    // mounted page is a live observer, so the key metadata and the count would
    // stay in the tab until a reload.
    const { client } = renderPage(OrgRole.Owner);
    // The tab mounts with the rest of the shell, before the keys land, so the
    // count is what to wait on rather than the tab itself.
    await waitFor(() =>
      expect(screen.getByTestId('bucket-keys-tab')).toHaveTextContent('API Keys1'),
    );

    // What a /me refetch after a demotion does.
    act(() => seedPermissions(client, OrgRole.ReadOnly));

    await waitFor(() => expect(screen.queryByTestId('bucket-keys-tab')).not.toBeInTheDocument());
    // The cached response is still there — the read is what changed.
    expect(client.getQueryData(queryKeys.bucketAccessKeys(BUCKET, REGION))).toBeDefined();
  });
});

// FIL-1078 fixed this for the list pages; opening a bucket kept the old
// behaviour, returning a centered spinner in front of the whole page.
describe('BucketDetailPage — loading', () => {
  it('keeps the page shell up while the listing loads, and never blanks it', async () => {
    // The bucket metadata never resolves. The listing is gated on it, so both
    // stay pending for the whole test rather than racing the assertions.
    mockApiRequest.mockImplementation((path: string) =>
      path.startsWith('/access-keys') || path.includes('/analytics')
        ? respond(path)
        : new Promise(() => {}),
    );
    renderPage(OrgRole.Owner);

    // The bucket's name comes from the route, so it has no reason to wait on a
    // request, and neither does the way back out.
    expect(await screen.findByRole('heading', { name: BUCKET })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Buckets' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading objects' })).toBeInTheDocument();
    // The details state the bucket's metadata, so they wait for it.
    expect(screen.getByRole('button', { name: 'Bucket details' })).toBeDisabled();
    // A count of zero on a bucket whose listing has not arrived is a guess.
    expect(screen.getByTestId('bucket-objects-tab')).toHaveTextContent(/^Objects$/);
    // The placeholder mirrors the real table: column labels are known before any
    // row is, so they are shown rather than pulsed.
    for (const label of ['Name', 'Size', 'Last modified']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument();
    }
  });

  it('states the object count once the listing has actually arrived', async () => {
    renderPage(OrgRole.Owner);

    await waitFor(() =>
      expect(screen.getByTestId('bucket-objects-tab')).toHaveTextContent('Objects1'),
    );
    expect(screen.queryByRole('status', { name: 'Loading objects' })).not.toBeInTheDocument();
  });
});

describe('BucketDetailPage — the object controls', () => {
  it('gives an Owner upload, row delete, and both routes to a bulk delete', async () => {
    renderPage(OrgRole.Owner);

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload object' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${OBJECT_KEY}` }));
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    // The server-side job, which empties the whole bucket rather than a
    // selection. Rare and destructive, so it waits in the header's menu.
    fireEvent.click(screen.getByRole('button', { name: 'Bucket actions' }));
    expect(screen.getByRole('menuitem', { name: 'Empty bucket' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bucket actions' }));

    // Selecting a row is the only way to the bulk bar, so it stands in for both.
    fireEvent.click(screen.getByRole('checkbox', { name: `Select ${OBJECT_KEY}` }));

    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('offers no upload to a role without objects.write', async () => {
    renderPage(OrgRole.ReadOnly);

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upload object' })).not.toBeInTheDocument();
  });

  // Row delete, selection, and the empty-bucket job are one permission, so a
  // role without it gets none of the three rather than a checkbox that leads to
  // a 403.
  it('offers no delete of any kind to a role without objects.delete', async () => {
    renderPage(OrgRole.ReadOnly);

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    // Empty bucket is the header menu's only item, so without it there is no
    // menu. Checked before the row's menu opens, which hides the page behind it.
    expect(screen.queryByRole('button', { name: 'Bucket actions' })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${OBJECT_KEY}` }));
    expect(await screen.findByRole('menuitem', { name: 'Share link' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
  });
});

describe('BucketDetailPage: the Empty bucket dialog', () => {
  async function openEmptyBucket() {
    fireEvent.click(await screen.findByRole('button', { name: 'Bucket actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Empty bucket' }));
    return screen.findByTestId('empty-bucket-dialog');
  }

  /** What `/me` refetches do when a role loses the permission. */
  async function loseDelete(client: QueryClient) {
    act(() => seedPermissions(client, OrgRole.ReadOnly));
    await waitFor(() =>
      expect(screen.queryByTestId('empty-bucket-dialog')).not.toBeInTheDocument(),
    );
  }

  /** The same, once the permission is back: the menu's return shows it arrived. */
  async function regainDelete(client: QueryClient) {
    act(() => seedPermissions(client, OrgRole.Owner));
    await screen.findByRole('button', { name: 'Bucket actions' });
  }

  function typeBucketName() {
    fireEvent.change(screen.getByRole('textbox', { name: /to confirm/ }), {
      target: { value: BUCKET },
    });
  }

  it('closes when the caller loses objects.delete', async () => {
    const { client } = renderPage(OrgRole.Owner);
    await openEmptyBucket();

    await loseDelete(client);
  });

  it('stays closed when the permission comes back', async () => {
    const { client } = renderPage(OrgRole.Owner);
    await openEmptyBucket();

    await loseDelete(client);
    await regainDelete(client);

    expect(screen.queryByTestId('empty-bucket-dialog')).not.toBeInTheDocument();
  });

  it('asks for the bucket name again after the permission is lost and regained', async () => {
    const { client } = renderPage(OrgRole.Owner);
    await openEmptyBucket();
    typeBucketName();

    await loseDelete(client);
    await regainDelete(client);
    await openEmptyBucket();

    expect(screen.getByRole('textbox', { name: /to confirm/ })).toHaveValue('');
  });

  it('opens on the confirmation, not on the job started before the permission was lost', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      path.includes('/bulk-delete')
        ? Promise.resolve({
            job: { jobId: 'any-job', status: BulkDeleteJobStatus.Running, deletedCount: 0 },
          })
        : respond(path),
    );
    const { client } = renderPage(OrgRole.Owner);
    await openEmptyBucket();
    typeBucketName();
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }));
    expect(await screen.findByRole('button', { name: 'Close' })).toBeInTheDocument();

    await loseDelete(client);
    await regainDelete(client);
    await openEmptyBucket();

    expect(screen.getByRole('button', { name: 'Delete everything' })).toBeInTheDocument();
  });
});

describe('BucketDetailPage: the bucket details', () => {
  /** Opens the details once the bucket's metadata has arrived, and returns them. */
  async function openDetails() {
    const button = screen.getByRole('button', { name: 'Bucket details' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    return screen.findByRole('dialog', { name: BUCKET });
  }

  it('keeps the data protection settings off the page until the details are opened', async () => {
    renderPage(OrgRole.Owner);

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    expect(screen.queryByText('Versioning')).not.toBeInTheDocument();
  });

  it('lists what to connect with, and what analytics counts in a bucket with folders', async () => {
    // A folder at the root: one listing no longer covers the bucket.
    mockParseListObjects.mockReturnValue({
      ...ONE_OBJECT_LISTING,
      commonPrefixes: ['any-folder/'],
    });
    mockApiRequest.mockImplementation((path: string) =>
      path.includes('/analytics')
        ? Promise.resolve({ objectCount: 1204, bytesUsed: 588_390 })
        : respond(path),
    );
    renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    await waitFor(() =>
      expect(within(details).getByTestId('bucket-details-drawer-facts')).toHaveTextContent(
        `S3 endpoint${getS3Endpoint(REGION, FILONE_STAGE)}` +
          `S3 paths3://${BUCKET}` +
          'Objects1,204' +
          'Storage used588.4 KB',
      ),
    );
  });

  it('counts the listed objects, as the Objects tab does, while analytics lags at zero', async () => {
    renderPage(OrgRole.ReadOnly);
    expect(await screen.findByTestId('object-row')).toBeInTheDocument();

    const details = await openDetails();

    expect(screen.getByTestId('bucket-objects-tab')).toHaveTextContent('Objects1');
    expect(within(details).getByTestId('bucket-details-drawer-facts')).toHaveTextContent(
      'Objects1Storage used',
    );
  });

  it('says storage is not available when analytics fails', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      path.includes('/analytics') ? Promise.reject(new Error('any failure')) : respond(path),
    );
    renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    expect(within(details).getByTestId('bucket-details-drawer-facts')).toHaveTextContent(
      'Storage usedNot available',
    );
  });

  it('states when the bucket was created, not a bucket of the same name in another region', async () => {
    const createdAt = '2026-03-27T12:00:00Z';
    mockBucketList.mockResolvedValue({
      buckets: [
        {
          bucketName: BUCKET,
          region: S3Region.UsEast1,
          createdAt: '2025-01-15T12:00:00Z',
          isPublic: false,
        },
        { bucketName: BUCKET, region: REGION, createdAt, isPublic: false },
      ],
    });
    renderPage(OrgRole.ReadOnly);

    const facts = within(await openDetails()).getByTestId('bucket-details-drawer-facts');

    await waitFor(() => expect(facts).toHaveTextContent(`Created${formatDate(createdAt)}`));
  });

  it.each([
    ['fails to load', () => Promise.reject(new Error('any failure'))],
    [
      'is missing the region the bucket is in',
      () => Promise.resolve({ buckets: [], unavailableRegions: [REGION] }),
    ],
  ])('leaves the creation date out when the bucket list %s', async (_reason, listBuckets) => {
    mockBucketList.mockImplementation(listBuckets);
    const { client } = renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    // The list has answered, so the row is absent rather than still to come.
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.buckets)).toMatchObject({ fetchStatus: 'idle' }),
    );
    expect(within(details).queryByText('Created')).not.toBeInTheDocument();
  });

  it('does not list every bucket until the details are opened', async () => {
    renderPage(OrgRole.ReadOnly);
    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    expect(mockBucketList).not.toHaveBeenCalled();

    await openDetails();

    await waitFor(() => expect(mockBucketList).toHaveBeenCalledTimes(1));
  });

  it('copies the region code, the endpoint and the path, each from its own row', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    renderPage(OrgRole.ReadOnly);

    const facts = within(await openDetails()).getByTestId('bucket-details-drawer-facts');
    for (const button of within(facts).getAllByRole('button', { name: 'Copy to clipboard' })) {
      fireEvent.click(button);
    }

    expect(writeText.mock.calls.map(([value]) => value)).toStrictEqual([
      REGION,
      getS3Endpoint(REGION, FILONE_STAGE),
      `s3://${BUCKET}`,
    ]);
  });

  it('states each setting as off for a bucket created with none', async () => {
    renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    expect(
      within(details).getByTestId('bucket-details-drawer-section-data-protection'),
    ).toHaveTextContent(
      'Data protection' +
        'Versioning' +
        'Disabled' +
        'Object Lock' +
        'Disabled' +
        'Retention' +
        'None',
    );
  });

  it.each([
    ['Versioning', 'Keeps multiple versions of each object.'],
    ['Object Lock', 'Prevents deletion or modification during a retention period.'],
    ['Retention', 'How long new objects stay protected from deletion or changes.'],
  ])('explains %s in a help tooltip a keyboard can reach', async (_setting, help) => {
    renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    expect(within(details).getByLabelText(help)).toHaveAttribute('tabindex', '0');
  });

  it('states the retention policy of a bucket created with one', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      path === `/buckets/${BUCKET}?region=${REGION}`
        ? Promise.resolve({
            bucket: {
              bucketName: BUCKET,
              region: REGION,
              isPublic: false,
              versioning: true,
              objectLockEnabled: true,
              defaultRetention: 'compliance',
              retentionDuration: 30,
              retentionDurationType: 'd',
            },
          })
        : respond(path),
    );
    renderPage(OrgRole.ReadOnly);

    const details = await openDetails();

    expect(
      within(details).getByTestId('bucket-details-drawer-section-data-protection'),
    ).toHaveTextContent(/VersioningEnabled.*Object LockEnabled.*RetentionCompliance · 30 days/);
  });
});

// A bucket the create form just made opens here, so the empty state carries the
// API key step the form no longer asks about.
describe('BucketDetailPage — an empty bucket', () => {
  beforeEach(() =>
    mockParseListObjects.mockReturnValue({ objects: [], commonPrefixes: [], isTruncated: false }),
  );

  it('opens the Add key modal from the empty state when no key reaches the bucket', async () => {
    mockBucketKeys.mockReturnValue([]);
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('button', { name: 'Create API key' }));

    expect(await screen.findByTestId('add-bucket-key-modal')).toBeInTheDocument();
  });

  it('offers Create API key when every key that reaches the bucket has expired', async () => {
    mockBucketKeys.mockReturnValue([{ ...ACCESS_KEY, status: 'expired' }]);
    renderPage(OrgRole.Owner);

    expect(await screen.findByRole('button', { name: 'Create API key' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View API keys' })).not.toBeInTheDocument();
  });

  it('switches to the API Keys tab when keys reach the bucket already', async () => {
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('button', { name: 'View API keys' }));

    expect(screen.getByTestId('bucket-keys-tab')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens no Add key modal from View API keys', async () => {
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('button', { name: 'View API keys' }));

    expect(screen.queryByTestId('add-bucket-key-modal')).not.toBeInTheDocument();
  });

  // A failed list says nothing about whether keys exist, and a new key could duplicate one.
  it('offers no key step when the key list fails to load', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      path.startsWith('/access-keys')
        ? Promise.reject(Object.assign(new Error('Service unavailable'), { status: 503 }))
        : respond(path),
    );
    renderPage(OrgRole.Owner);

    expect(await screen.findByText('This bucket is empty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /API key/ })).not.toBeInTheDocument();
  });

  it('keeps the loading placeholder, not the empty state, until permissions load', async () => {
    mockGetMe.mockReturnValue(new Promise(() => {}));
    renderPage(OrgRole.Owner, { arePermissionsKnown: false });

    // The listing has answered once the Objects tab shows its count.
    expect(
      await within(screen.getByTestId('bucket-objects-tab')).findByText('0'),
    ).toBeInTheDocument();

    expect(screen.getByLabelText('Loading objects')).toBeInTheDocument();
  });

  // The button sits in the Objects panel, which the switch replaces.
  it('moves focus onto the API Keys tab after View API keys switches to it', async () => {
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('button', { name: 'View API keys' }));

    await waitFor(() => expect(screen.getByTestId('bucket-keys-tab')).toHaveFocus());
  });

  it('keeps the loading placeholder, not the empty state, until the key list answers', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      // A key list that never answers.
      path.startsWith('/access-keys') ? new Promise(() => {}) : respond(path),
    );
    renderPage(OrgRole.Owner);

    // The listing has answered once the Objects tab shows its count.
    expect(
      await within(screen.getByTestId('bucket-objects-tab')).findByText('0'),
    ).toBeInTheDocument();

    expect(screen.getByLabelText('Loading objects')).toBeInTheDocument();
    expect(screen.queryByText('This bucket is empty')).not.toBeInTheDocument();
  });

  it('offers no Create API key to a role without keys.create', async () => {
    renderPage(OrgRole.ReadOnly);

    expect(await screen.findByText('This bucket is empty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create API key' })).not.toBeInTheDocument();
  });
});

describe('BucketDetailPage — sharing from a row', () => {
  // A Member cannot read billing, so the plan is unknown and Share is offered:
  // the presign endpoint applies the plan rule itself.
  it('opens the share dialog for the row it was clicked on', async () => {
    renderPage(OrgRole.Member);

    fireEvent.click(await screen.findByRole('button', { name: `Actions for ${OBJECT_KEY}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Share link' }));

    expect(await screen.findByTestId('share-object-modal')).toBeInTheDocument();
  });

  it('keeps Share visible but disabled, saying why, while the plan is a trial', async () => {
    mockGetBilling.mockResolvedValueOnce({
      subscription: { planId: PlanId.FreeTrial, status: SubscriptionStatus.Trialing },
    });
    renderPage(OrgRole.Owner);
    await waitFor(() => expect(mockGetBilling).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: `Actions for ${OBJECT_KEY}` }));

    expect(
      await screen.findByRole('menuitem', { name: 'Share link (paid plans)' }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('enables Share once the plan is paid', async () => {
    mockGetBilling.mockResolvedValueOnce({
      subscription: { planId: PlanId.PayAsYouGo, status: SubscriptionStatus.Active },
    });
    renderPage(OrgRole.Owner);

    await waitFor(() => expect(mockGetBilling).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: `Actions for ${OBJECT_KEY}` }));

    expect(await screen.findByRole('menuitem', { name: 'Share link' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });
});

describe('BucketDetailPage: a folder that spans pages', () => {
  it('moves to the next page of the folder from the pager', async () => {
    mockParseListObjects
      .mockReturnValueOnce({ ...ONE_OBJECT_LISTING, nextToken: 'any-token', isTruncated: true })
      .mockReturnValue({
        objects: [{ key: 'any-later-object', sizeBytes: 1, lastModified: '2026-01-01T00:00:00Z' }],
        commonPrefixes: [],
        isTruncated: false,
      });
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));

    expect(await screen.findByText('any-later-object')).toBeInTheDocument();
    expect(screen.getByTestId('listing-pager-range')).toHaveTextContent('Showing 2–2');
  });
});

describe('BucketDetailPage: searching a folder', () => {
  it('says how search matches when a search finds nothing', async () => {
    renderPage(OrgRole.Owner);
    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    // Every listing from here on is the search's, and it matches nothing.
    mockParseListObjects.mockReturnValue({ objects: [], commonPrefixes: [], isTruncated: false });

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'any-missing' } });

    expect(
      await screen.findByText('No names in this bucket start with “any-missing”'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/To look inside a folder, open it or type its path/),
    ).toBeInTheDocument();
  });

  it('lists the bucket again once the search is cleared', async () => {
    renderPage(OrgRole.Owner);
    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    mockParseListObjects.mockReturnValue({ objects: [], commonPrefixes: [], isTruncated: false });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'any-missing' } });
    const miss = await screen.findByText('No names in this bucket start with “any-missing”');
    mockParseListObjects.mockReturnValue(ONE_OBJECT_LISTING);

    // The empty state's labelled button, not the field's own × (named the same).
    const emptyState = miss.parentElement ?? document.body;
    fireEvent.click(within(emptyState).getByRole('button', { name: 'Clear search' }));

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
  });
});

describe('BucketDetailPage: deleting a folder', () => {
  const FOLDER_LISTING: ListObjectsResponse = {
    ...ONE_OBJECT_LISTING,
    commonPrefixes: ['any-folder/'],
  };

  beforeEach(() => {
    mockParseListObjects.mockReturnValue(FOLDER_LISTING);
    vi.stubGlobal('crypto', { randomUUID: () => '3f1a6b2c-8d4e-4f0a-9b3c-1d2e3f4a5b6c' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Answers the job's start with a job already finished, as a small folder's is. */
  function answerBulkDeleteWithCompletedJob() {
    mockApiRequest.mockImplementation((path: string) =>
      path.includes('/bulk-delete')
        ? Promise.resolve({
            job: {
              jobId: 'any-job',
              bucketName: BUCKET,
              region: REGION,
              prefix: 'any-folder/',
              scope: 'allVersions',
              status: 'completed',
              deletedCount: 2,
              failedCount: 0,
              failures: [],
              startedAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          })
        : respond(path),
    );
  }

  /** Ticks the folder, then confirms the delete from the selection bar. */
  async function deleteSelectedFolder() {
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select folder any-folder' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByTestId('delete-folders-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    return dialog;
  }

  /** Answers the start with a running job, and every progress read with it finished. */
  function answerBulkDeleteWithJobThatFinishesOnFirstPoll() {
    const job = {
      jobId: 'any-job',
      bucketName: BUCKET,
      region: REGION,
      prefix: 'any-folder/',
      scope: 'allVersions',
      deletedCount: 2,
      failedCount: 0,
      failures: [],
      startedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    mockApiRequest.mockImplementation((path: string) => {
      if (path.includes('/bulk-delete-jobs/')) {
        return Promise.resolve({ job: { ...job, status: 'completed' } });
      }
      if (path.includes('/bulk-delete'))
        return Promise.resolve({ job: { ...job, status: 'running' } });
      return respond(path);
    });
  }

  it('offers no folder checkbox to a role without objects.delete', async () => {
    renderPage(OrgRole.ReadOnly);

    expect(await screen.findByTestId('folder-row')).toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: 'Select folder any-folder' }),
    ).not.toBeInTheDocument();
  });

  it('confirms by naming the folder and saying everything in it goes', async () => {
    renderPage(OrgRole.Owner);

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select folder any-folder' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    expect(await screen.findByTestId('delete-folders-dialog')).toHaveTextContent(
      'Everything in any-folder/ will be permanently deleted',
    );
  });

  it('starts a server-side deletion of the folder by its prefix', async () => {
    mockApiRequest.mockImplementation((path: string) =>
      path.includes('/bulk-delete')
        ? new Promise(() => {}) // the job's start is what this test reads
        : respond(path),
    );
    renderPage(OrgRole.Owner);

    await deleteSelectedFolder();

    await waitFor(() =>
      expect(
        mockApiRequest.mock.calls.filter(([path]) => String(path).includes('/bulk-delete')),
      ).toMatchObject([
        [
          `/buckets/${BUCKET}/bulk-delete?region=${REGION}`,
          { method: 'POST', body: expect.stringContaining('"prefix":"any-folder/"') },
        ],
      ]),
    );
  });

  it('lists the bucket and its analytics again once the deletion finishes', async () => {
    answerBulkDeleteWithCompletedJob();
    const { client } = renderPage(OrgRole.Owner);
    const invalidate = vi.spyOn(client, 'invalidateQueries');

    const dialog = await deleteSelectedFolder();

    expect(await within(dialog).findByText('Folder deleted')).toBeInTheDocument();
    expect(invalidate.mock.calls).toEqual(
      expect.arrayContaining([
        [{ queryKey: queryKeys.objects(BUCKET, REGION) }],
        [{ queryKey: queryKeys.bucketAnalytics(BUCKET, REGION) }],
      ]),
    );
  });

  // The listing read as the job finishes can still hold the folder, so the
  // dialog's Close lists the bucket again rather than leaving it until a reload.
  it('drops a deleted folder from the list when the finished dialog is closed', async () => {
    answerBulkDeleteWithCompletedJob();
    renderPage(OrgRole.Owner);
    const dialog = await deleteSelectedFolder();
    await within(dialog).findByText('Folder deleted');
    // Every listing from here on is the bucket without the folder.
    mockParseListObjects.mockReturnValue(ONE_OBJECT_LISTING);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(screen.queryByTestId('folder-row')).not.toBeInTheDocument());
  });
  // The browser is replaced by a skeleton while another folder loads, so the
  // page, not the browser, watches the jobs.
  it('lists the bucket again when a deletion finishes after the user opens another folder', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answerBulkDeleteWithJobThatFinishesOnFirstPoll();
    const { client, rerender } = renderPage(OrgRole.Owner);
    const dialog = await deleteSelectedFolder();
    await within(dialog).findByText('Deleting 1 folder');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    // The other folder's listing never answers, so its skeleton stays up.
    mockExecutePresignedUrl.mockImplementation(() => new Promise(() => {}));
    rerender(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BucketDetailPage bucketName={BUCKET} region={REGION} prefix="other-folder/" />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText('Loading objects')).toBeInTheDocument();
    const invalidate = vi.spyOn(client, 'invalidateQueries');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(invalidate.mock.calls).toEqual(
      expect.arrayContaining([[{ queryKey: queryKeys.objects(BUCKET, REGION) }]]),
    );
    vi.useRealTimers();
  });

  it('keeps a folder selected when its deletion could not start', async () => {
    mockParseListObjects.mockReturnValue({
      ...ONE_OBJECT_LISTING,
      commonPrefixes: ['any-folder/', 'other-folder/'],
    });
    mockApiRequest.mockImplementation((path: string, init?: { body?: string }) => {
      if (!path.includes('/bulk-delete')) return respond(path);
      // other-folder/ is refused; any-folder/ starts and finishes at once.
      if (init?.body?.includes('other-folder/')) return Promise.reject(new Error('any refusal'));
      return Promise.resolve({
        job: {
          jobId: 'any-job',
          bucketName: BUCKET,
          region: REGION,
          prefix: 'any-folder/',
          scope: 'allVersions',
          status: 'completed',
          deletedCount: 2,
          failedCount: 0,
          failures: [],
          startedAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      });
    });
    renderPage(OrgRole.Owner);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select folder any-folder' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder other-folder' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByTestId('delete-folders-dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(await within(dialog).findByText('Some folders remain')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select folder other-folder' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select folder any-folder' })).not.toBeChecked();
  });
});

const NO_MATCH_LISTING: ListObjectsResponse = {
  objects: [],
  commonPrefixes: [],
  isTruncated: false,
};

/** Searches for a name nothing starts with, and returns the empty state that says so. */
async function searchForMissingName() {
  expect(await screen.findByTestId('object-row')).toBeInTheDocument();
  mockParseListObjects.mockReturnValue(NO_MATCH_LISTING);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'any-missing' } });
  return screen.findByText('No names in this bucket start with “any-missing”');
}

describe('BucketDetailPage: clearing a search that found nothing', () => {
  it('keeps the miss on screen, not the empty bucket, while the cleared box waits to list', async () => {
    renderPage(OrgRole.Owner);
    await searchForMissingName();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });

    expect(screen.queryByText('This bucket is empty')).not.toBeInTheDocument();
    expect(
      screen.getByText('No names in this bucket start with “any-missing”'),
    ).toBeInTheDocument();
  });

  it('shows no empty bucket while the unsearched listing loads again', async () => {
    const { client } = renderPage(OrgRole.Owner);
    await searchForMissingName();
    // The unsearched listing has left the cache, and its refetch stays in flight.
    client.removeQueries({
      queryKey: queryKeys.objectsPage({
        bucketName: BUCKET,
        region: REGION,
        prefix: '',
        search: '',
        cursor: null,
      }),
    });
    mockExecutePresignedUrl.mockImplementation(() => new Promise(() => {}));

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    await waitFor(() => expect(mockExecutePresignedUrl).toHaveBeenCalledTimes(3));

    expect(screen.queryByText('This bucket is empty')).not.toBeInTheDocument();
  });
});

describe('BucketDetailPage: a search whose listing fails', () => {
  /** Searches with every listing from here on failing, and returns the error shown. */
  async function searchWithFailingListing() {
    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
    mockParseListObjects.mockImplementation(() => {
      throw new Error('any listing failure');
    });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'any-search' } });
    return screen.findByRole('alert');
  }

  it('shows the failure with Try again in place of the table', async () => {
    renderPage(OrgRole.Owner);

    const alert = await searchWithFailingListing();

    expect(alert).toHaveTextContent('Objects did not load');
    expect(alert).toHaveTextContent('any listing failure');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('keeps the search box, so the search can be cleared', async () => {
    renderPage(OrgRole.Owner);
    await searchWithFailingListing();
    mockParseListObjects.mockReturnValue(ONE_OBJECT_LISTING);

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });

    expect(await screen.findByTestId('object-row')).toBeInTheDocument();
  });
});

describe('BucketDetailPage: a link to an object whose folder fails to list', () => {
  it('shows the object panel beside the failure', async () => {
    mockParseListObjects.mockImplementation(() => {
      throw new Error('any listing failure');
    });

    renderPage(OrgRole.Owner, { openObject: { key: 'any-key' } });

    expect(await screen.findByText('Objects did not load')).toBeInTheDocument();
    expect(await screen.findByTestId('object-details-drawer-panel')).toBeInTheDocument();
  });
});
