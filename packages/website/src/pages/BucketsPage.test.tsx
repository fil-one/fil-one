import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiErrorCode, OrgRole, S3Region } from '@filone/shared';
import type { ListBucketsResponse } from '@filone/shared';

import { ANALYTICS_CONCURRENCY } from '../components/BucketStorageLine.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';
import { seedPermissions } from '../lib/test-permissions.js';
import { BucketsPage } from './BucketsPage.js';

// ---------------------------------------------------------------------------
// Mocks — API client boundary + router
// ---------------------------------------------------------------------------

const mockApiRequest = vi.fn();

vi.mock('../lib/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
}));

vi.mock('@tanstack/react-router', () => ({
  // `params`/`search` are router-only props — dropping them keeps them off the DOM.
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
  useNavigate: () => mockNavigate,
}));

const mockNavigate = vi.fn();

// The delete dialog asks S3 directly whether the bucket is empty, through a
// presigned ListObjectVersions URL. The parser stays real; only the fetch of
// the presigned URL is stood in for.
const mockExecutePresignedUrl = vi.fn();
vi.mock('../lib/aurora-s3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/aurora-s3.js')>()),
  executePresignedUrl: (...args: unknown[]) => mockExecutePresignedUrl(...args),
}));

// ---------------------------------------------------------------------------
// Fixtures + helpers
// ---------------------------------------------------------------------------

const BUCKETS: ListBucketsResponse = {
  buckets: [
    {
      bucketName: 'my-bucket',
      region: S3Region.EuWest1,
      createdAt: '2026-07-01T00:00:00Z',
      isPublic: false,
    },
  ],
};

// The row's storage line reads this endpoint independently of the bucket list.
const EMPTY_ANALYTICS = { bytesUsed: 0, objectCount: 0 };

const EMPTY_LISTING = '<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>';
const ONE_OBJECT_LISTING =
  '<ListVersionsResult><IsTruncated>true</IsTruncated><Version><Key>photo.jpg</Key>' +
  '<VersionId>null</VersionId><IsLatest>true</IsLatest><Size>10</Size></Version></ListVersionsResult>';

function mockBucketListing(xml: string) {
  mockExecutePresignedUrl.mockResolvedValue({ text: () => Promise.resolve(xml) });
}

function mockApiResponses(deleteError?: Error) {
  mockBucketListing(EMPTY_LISTING);
  mockApiRequest.mockImplementation((path: string, options?: { method?: string }) => {
    if (options?.method === 'DELETE') {
      return deleteError ? Promise.reject(deleteError) : Promise.resolve(undefined);
    }
    if (path.startsWith('/presign')) {
      return Promise.resolve({ items: [{ url: 'https://s3.test/list', method: 'GET' }] });
    }
    if (path.includes('/analytics')) return Promise.resolve(EMPTY_ANALYTICS);
    return Promise.resolve(BUCKETS);
  });
}

/** The confirm button, once the emptiness check has let it go. */
async function enabledDeleteButton() {
  const button = await screen.findByRole('button', { name: 'Delete bucket' });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

function deleteCalls() {
  return mockApiRequest.mock.calls.filter(([, options]) => options?.method === 'DELETE');
}

const DEGRADED: ListBucketsResponse = {
  ...BUCKETS,
  unavailableRegions: [S3Region.UsEast1],
};

const DEGRADED_MESSAGE = 'Cannot list buckets in the us-east-1 region. Please try again later.';

function renderPage(role: OrgRole = OrgRole.Owner) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Delete is gated on `buckets.delete`, so the caller's role has to be in the
  // cache before the rows render or the control is absent for the wrong reason.
  seedPermissions(client, role);
  // The client comes back so a test can re-seed it mid-render, which is what a
  // role change under an open dialog looks like.
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BucketsPage />
        </ToastProvider>
      </QueryClientProvider>,
    ),
  };
}

// Resolves once the bucket list has rendered and its action menu is open, so
// the "Delete bucket" menu item is present.
async function renderPageWithBucketMenuOpen(role: OrgRole = OrgRole.Owner) {
  mockApiResponses();
  renderPage(role);
  fireEvent.click(await screen.findByRole('button', { name: 'Bucket actions' }));
  return screen.findByRole('menuitem', { name: 'Delete bucket' });
}

function rejectDeleteWith(error: Error) {
  mockApiResponses(error);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BucketsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Deleting a bucket is irreversible, so the menu item must not delete on click.
  it('asks for confirmation before deleting and does not delete', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();

    fireEvent.click(deleteMenuItem);

    expect(await screen.findByTestId('delete-bucket-dialog')).toBeInTheDocument();
    expect(await screen.findByText('This bucket will be permanently deleted.')).toBeInTheDocument();
    expect(deleteCalls()).toHaveLength(0);
  });

  it('holds the delete while it checks whether the bucket is empty', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    mockExecutePresignedUrl.mockReturnValue(new Promise(() => {}));

    fireEvent.click(deleteMenuItem);

    expect(await screen.findByText('Checking whether the bucket is empty')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete bucket' })).toBeDisabled();
  });

  it("asks S3 for one listing entry, in the bucket's own region", async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();

    fireEvent.click(deleteMenuItem);

    await waitFor(() =>
      expect(mockApiRequest).toHaveBeenCalledWith('/presign?region=eu-west-1', {
        method: 'POST',
        body: JSON.stringify([{ op: 'listObjectVersions', bucket: 'my-bucket', maxKeys: 1 }]),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  // Delete on a full bucket can only be refused, so the dialog says why and
  // sends the user to the bucket page, where Empty bucket is.
  it('points a bucket that still holds objects to its own page instead of deleting', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    mockBucketListing(ONE_OBJECT_LISTING);

    fireEvent.click(deleteMenuItem);

    expect(await screen.findByText('This bucket isn’t empty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete bucket' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Go to bucket' }));

    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/buckets/$bucketName',
      params: { bucketName: 'my-bucket' },
      search: { region: S3Region.EuWest1 },
    });
    expect(deleteCalls()).toHaveLength(0);
  });

  // A failed check is not a full bucket: the delete is offered, and the server's
  // own refusal still covers a bucket that turns out not to be empty.
  it('still offers the delete when the emptiness check fails', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    mockExecutePresignedUrl.mockRejectedValue(new Error('S3 request failed with status 403'));

    fireEvent.click(deleteMenuItem);

    fireEvent.click(await enabledDeleteButton());
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
  });

  it('deletes the bucket once the dialog is confirmed', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    fireEvent.click(deleteMenuItem);

    fireEvent.click(await enabledDeleteButton());

    await waitFor(() =>
      // The bucket's own region, not the default: a delete routed to the wrong
      // orchestrator reaches a region that has never heard of the bucket.
      expect(mockApiRequest).toHaveBeenCalledWith('/buckets/my-bucket?region=eu-west-1', {
        method: 'DELETE',
      }),
    );
    expect(await screen.findByText('Bucket "my-bucket" deleted')).toBeInTheDocument();
  });

  // A full bucket is user-fixable, so the error explains what to do and links the docs
  // instead of passing the raw API message through.
  it('explains how to empty the bucket when the API returns BUCKET_NOT_EMPTY', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    rejectDeleteWith(
      Object.assign(new Error('Bucket "my-bucket" is not empty.'), {
        status: 409,
        code: ApiErrorCode.BUCKET_NOT_EMPTY,
      }),
    );

    fireEvent.click(deleteMenuItem);
    fireEvent.click(await enabledDeleteButton());

    expect(await screen.findByText(/is not empty/)).toBeInTheDocument();
    expect(screen.getByText(/Delete its objects and object versions first/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /how to empty a bucket/ })).toHaveAttribute(
      'href',
      'https://docs.filone.com/storage/objects#deleting-objects',
    );
  });

  it('surfaces the API message for other delete failures', async () => {
    const deleteMenuItem = await renderPageWithBucketMenuOpen();
    rejectDeleteWith(Object.assign(new Error('Tenant setup is not complete'), { status: 503 }));

    fireEvent.click(deleteMenuItem);
    fireEvent.click(await enabledDeleteButton());

    expect(await screen.findByText('Tenant setup is not complete')).toBeInTheDocument();
  });

  // Hiding the row's Delete decides only what can be started. The confirmation
  // is state the caller chose before the demotion, and its Delete bucket button
  // would still issue the request the hidden control exists to avoid.
  it('closes an open delete confirmation when the caller loses buckets.delete', async () => {
    mockApiResponses();
    const { client } = renderPage(OrgRole.Owner);
    fireEvent.click(await screen.findByRole('button', { name: 'Bucket actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete bucket' }));
    expect(await screen.findByRole('button', { name: 'Delete bucket' })).toBeInTheDocument();

    // What a /me refetch after a demotion does.
    act(() => seedPermissions(client, OrgRole.Member));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Delete bucket' })).not.toBeInTheDocument(),
    );
  });

  // A Member creates buckets but does not delete them, so the control is absent
  // rather than disabled — the gate is on `buckets.delete` specifically, not on
  // bucket access in general.
  it('gives a Member no delete control', async () => {
    mockApiResponses();
    renderPage(OrgRole.Member);

    fireEvent.click(await screen.findByRole('button', { name: 'Bucket actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Browse objects' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete bucket' })).not.toBeInTheDocument();
  });
});

describe('BucketsPage degraded regions', () => {
  it("banners the failed region and still lists the healthy region's buckets", async () => {
    mockApiRequest.mockResolvedValue(DEGRADED);
    renderPage();

    expect(await screen.findByText(DEGRADED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText('my-bucket')).toBeInTheDocument();
  });

  it('shows the banner instead of the empty state when no buckets came back', async () => {
    mockApiRequest.mockResolvedValue({ buckets: [], unavailableRegions: [S3Region.UsEast1] });
    renderPage();

    expect(await screen.findByText(DEGRADED_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText('No buckets yet')).not.toBeInTheDocument();
  });

  it('shows no banner on a healthy response', async () => {
    mockApiRequest.mockResolvedValue(BUCKETS);
    renderPage();

    await screen.findByText('my-bucket');
    expect(screen.queryByText(/Cannot list buckets/)).not.toBeInTheDocument();
  });

  it('still shows the empty state when a healthy response has no buckets', async () => {
    mockApiRequest.mockResolvedValue({ buckets: [] });
    renderPage();

    expect(await screen.findByText('No buckets yet')).toBeInTheDocument();
  });

  it('surfaces the 503 message when every region is down', async () => {
    mockApiRequest.mockRejectedValue(Object.assign(new Error(DEGRADED_MESSAGE), { status: 503 }));
    renderPage();

    expect(await screen.findByText(DEGRADED_MESSAGE)).toBeInTheDocument();
  });
});

describe('BucketsPage: a list longer than one page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** `count` buckets named in order, `any-bucket-001` onwards, so a page reads as positions. */
  function manyBuckets(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...BUCKETS.buckets[0],
      bucketName: `any-bucket-${String(index + 1).padStart(3, '0')}`,
      // Two regions, so the region filter shows.
      region: index % 2 === 0 ? S3Region.EuWest1 : S3Region.UsEast1,
    }));
  }

  /** Answers every list request, filtered or not, with the same buckets. */
  async function renderBuckets(count: number) {
    const buckets = manyBuckets(count);
    mockApiRequest.mockImplementation((path: string) =>
      Promise.resolve(path.includes('/analytics') ? EMPTY_ANALYTICS : { buckets }),
    );
    renderPage();
    await screen.findByText('any-bucket-001');
    return buckets;
  }

  const rowNames = () =>
    screen.getAllByTestId('bucket-row').map((row) => row.getAttribute('data-bucket-name'));
  const range = () => screen.getByTestId('listing-pager-range').textContent;

  it('shows the first 50 buckets and the total', async () => {
    await renderBuckets(60);

    expect(rowNames()).toHaveLength(50);
    expect(range()).toBe('Showing 1–50 of 60');
  });

  it('shows the rest of the buckets on the next page', async () => {
    const buckets = await renderBuckets(60);

    fireEvent.click(screen.getByTestId('listing-pager-next'));

    expect(rowNames()).toStrictEqual(buckets.slice(50).map((b) => b.bucketName));
  });

  it('finds a bucket past the first page and shows it on page 1', async () => {
    const buckets = manyBuckets(60);
    // The server filters: a request with a search answers with the matches only.
    mockApiRequest.mockImplementation((path: string) => {
      if (path.includes('/analytics')) return Promise.resolve(EMPTY_ANALYTICS);
      const query = new URLSearchParams(path.split('?')[1]).get('search') ?? '';
      return Promise.resolve({ buckets: buckets.filter((b) => b.bucketName.includes(query)) });
    });
    renderPage();
    await screen.findByText('any-bucket-001');

    // Row 55 of the unfiltered list, so on the second page before the search.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: 'any-bucket-055' },
    });

    await waitFor(() => expect(rowNames()).toStrictEqual(['any-bucket-055']));
  });

  it('returns to the first page when the search changes', async () => {
    await renderBuckets(120);
    fireEvent.click(screen.getByTestId('listing-pager-next'));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: 'any-bucket' },
    });

    expect(range()).toBe('Showing 1–50 of 120');
  });

  it("holds Next until a new search's matches arrive", async () => {
    await renderBuckets(120);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: 'any-bucket' },
    });

    expect(screen.getByTestId('listing-pager-next')).toBeDisabled();
  });

  it("holds Next while a region filter's request is in flight", async () => {
    await renderBuckets(120);
    // A region filter is sent at once, with no debounce, so only the request itself is
    // waited on. It never answers here.
    mockApiRequest.mockImplementation(() => new Promise(() => {}));

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter buckets by region' }), {
      target: { value: S3Region.UsEast1 },
    });
    await waitFor(() =>
      expect(mockApiRequest).toHaveBeenCalledWith(`/buckets?region=${S3Region.UsEast1}`),
    );

    expect(screen.getByTestId('listing-pager-next')).toBeDisabled();
  });

  /** The unfiltered list loads and every search fails, until `recover` is called. */
  async function renderWithFailingSearch() {
    const buckets = manyBuckets(120);
    let failing = true;
    mockApiRequest.mockImplementation((path: string) => {
      if (path.includes('/analytics')) return Promise.resolve(EMPTY_ANALYTICS);
      const query = new URLSearchParams(path.split('?')[1]).get('search');
      if (!query) return Promise.resolve({ buckets });
      if (failing) return Promise.reject(new Error('any search failure'));
      return Promise.resolve({ buckets: buckets.filter((b) => b.bucketName.includes(query)) });
    });
    renderPage();
    await screen.findByText('any-bucket-001');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: 'any-bucket-055' },
    });
    await screen.findByText('any search failure');
    return { recover: () => (failing = false) };
  }

  it('shows the error in place of the unfiltered rows when a search fails', async () => {
    await renderWithFailingSearch();

    expect(screen.queryAllByTestId('bucket-row')).toHaveLength(0);
  });

  it('shows the matches once Try again succeeds after a failed search', async () => {
    const { recover } = await renderWithFailingSearch();
    recover();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(rowNames()).toStrictEqual(['any-bucket-055']));
  });

  it('brings the list and its pager back when a failed search is cleared', async () => {
    await renderWithFailingSearch();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: '' },
    });

    await waitFor(() => expect(screen.getByTestId('listing-pager-next')).toBeEnabled());
  });

  it("offers Next again once a new search's matches arrive", async () => {
    await renderBuckets(120);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search buckets by name' }), {
      target: { value: 'any-bucket' },
    });

    await waitFor(() => expect(screen.getByTestId('listing-pager-next')).toBeEnabled());
  });

  it('returns to the first page when the region filter changes', async () => {
    await renderBuckets(120);
    fireEvent.click(screen.getByTestId('listing-pager-next'));

    fireEvent.change(screen.getByRole('combobox', { name: 'Filter buckets by region' }), {
      target: { value: S3Region.UsEast1 },
    });

    expect(range()).toBe('Showing 1–50 of 120');
  });

  it('returns to the first page when the sort changes', async () => {
    await renderBuckets(120);
    fireEvent.click(screen.getByTestId('listing-pager-next'));

    fireEvent.click(screen.getByRole('button', { name: /^Name/ }));

    expect(range()).toBe('Showing 1–50 of 120');
  });
});

describe('BucketsPage storage line', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(`asks for the analytics of at most ${ANALYTICS_CONCURRENCY} buckets at a time`, async () => {
    mockBucketsWithPendingAnalytics(ANALYTICS_CONCURRENCY + 3);
    renderPage();
    await waitFor(() => expect(analyticsCalls()).toHaveLength(ANALYTICS_CONCURRENCY));

    // Give any request over the limit the chance to go out.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(analyticsCalls()).toHaveLength(ANALYTICS_CONCURRENCY);
  });

  it("asks for the next bucket's analytics once an earlier one answers", async () => {
    const answers = mockBucketsWithPendingAnalytics(ANALYTICS_CONCURRENCY + 3);
    renderPage();
    await waitFor(() => expect(analyticsCalls()).toHaveLength(ANALYTICS_CONCURRENCY));

    act(() => answers[0]());

    await waitFor(() => expect(analyticsCalls()).toHaveLength(ANALYTICS_CONCURRENCY + 1));
  });
});

/**
 * A list of buckets whose analytics requests stay pending until the test
 * answers them. Returns one answer function per request, in request order.
 */
function mockBucketsWithPendingAnalytics(bucketCount: number): Array<() => void> {
  const buckets = Array.from({ length: bucketCount }, (_, index) => ({
    ...BUCKETS.buckets[0],
    bucketName: `any-bucket-${index}`,
  }));
  const answers: Array<() => void> = [];
  mockApiRequest.mockImplementation((path: string, options?: { signal?: AbortSignal }) => {
    if (!path.includes('/analytics')) return Promise.resolve({ buckets });
    return new Promise((resolve, reject) => {
      answers.push(() => resolve(EMPTY_ANALYTICS));
      // Rejects on abort as fetch does.
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
    });
  });
  return answers;
}

function analyticsCalls() {
  return mockApiRequest.mock.calls.filter(([path]) => String(path).includes('/analytics'));
}
