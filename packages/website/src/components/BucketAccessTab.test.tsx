import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OrgRole, S3Region } from '@filone/shared';
import type { ServiceAccessKey } from '@filone/shared';

vi.mock('../lib/api.js', () => ({
  apiRequest: vi.fn(),
  getMe: vi.fn(() => new Promise(() => {})),
}));

import { BucketAccessTab, KEYS_PAGE_SIZE } from './BucketAccessTab.js';
import { ToastProvider } from './Toast/ToastProvider.js';
import { seedPermissions } from '../lib/test-permissions.js';

const USER_1 = '00000000-0000-0000-0000-000000000001';
const USER_2 = '00000000-0000-0000-0000-000000000002';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function key(over: Partial<ServiceAccessKey> = {}): ServiceAccessKey {
  return {
    type: 'service',
    id: 'key-1',
    keyName: 'my key',
    accessKeyId: 'ACCESS_KEY_12345EXAMPL',
    createdAt: '2026-01-15T10:00:00Z',
    status: 'active',
    permissions: ['read', 'list'],
    bucketScope: 'specific',
    buckets: ['my-bucket'],
    regions: [S3Region.UsEast1],
    // `seedPermissions` writes userId USER_1.
    createdBy: USER_1,
    ...over,
  };
}

function renderTab(
  props: Partial<React.ComponentProps<typeof BucketAccessTab>> = {},
  role: OrgRole = OrgRole.Owner,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedPermissions(client, role);
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <BucketAccessTab
          bucketName="my-bucket"
          region={S3Region.UsEast1}
          accessKeys={[]}
          accessKeysLoading={false}
          onCreateOpen={() => {}}
          {...props}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BucketAccessTab — the keys list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says a request failed rather than calling the bucket empty', () => {
    // "No access keys yet" over a failed request is a claim about the bucket,
    // and it came with a Create button under it.
    renderTab({ accessKeysError: true, accessKeysErrorMessage: 'Service unavailable' });

    expect(screen.getByText('Service unavailable')).toBeInTheDocument();
    expect(screen.queryByText('No access keys yet')).not.toBeInTheDocument();
  });

  it('keeps the empty state for an empty bucket', () => {
    renderTab();

    expect(screen.getByText('No access keys yet')).toBeInTheDocument();
  });

  it('asks for the keys again from the failure notice', () => {
    const onRetry = vi.fn();
    renderTab({ accessKeysError: true, onRetry });

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('offers one way to create a key in an empty bucket', () => {
    renderTab();

    expect(screen.getByRole('button', { name: /Create your first key/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add key' })).not.toBeInTheDocument();
  });

  it('shows no Add key while the keys load', () => {
    renderTab({ accessKeysLoading: true });

    expect(screen.queryByRole('button', { name: 'Add key' })).not.toBeInTheDocument();
  });

  it('keeps Add key above the table once the bucket has keys', () => {
    renderTab({ accessKeys: [key()] });

    expect(screen.getByRole('button', { name: 'Add key' })).toBeInTheDocument();
  });

  it('drops the invitation to create for a role that cannot', () => {
    renderTab({}, OrgRole.ReadOnly);

    expect(screen.getByText('Keys with access to this bucket appear here')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create your first key/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add key' })).not.toBeInTheDocument();
  });
});

describe('BucketAccessTab — who may revoke', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives a Member the action on the key they minted', () => {
    renderTab({ accessKeys: [key()] }, OrgRole.Member);

    expect(screen.getByRole('button', { name: /^Actions for / })).toBeInTheDocument();
  });

  it('withholds it on a key somebody else minted', () => {
    renderTab({ accessKeys: [key({ createdBy: USER_2 })] }, OrgRole.Member);

    expect(screen.queryByRole('button', { name: /^Actions for / })).not.toBeInTheDocument();
  });

  it('gives an Admin the action on every key', () => {
    renderTab({ accessKeys: [key(), key({ id: 'key-2', createdBy: USER_2 })] }, OrgRole.Admin);

    expect(screen.getAllByRole('button', { name: /^Actions for / })).toHaveLength(2);
  });

  it('gives ReadOnly none', () => {
    renderTab({ accessKeys: [key()] }, OrgRole.ReadOnly);

    expect(screen.queryByRole('button', { name: /^Actions for / })).not.toBeInTheDocument();
  });
});

describe('BucketAccessTab paging', () => {
  /** One more key than a page holds, so the list runs to a second page. */
  const overOnePage = Array.from({ length: KEYS_PAGE_SIZE + 1 }, (_, index) =>
    key({ id: `any-key-${index}`, keyName: `any key ${index}` }),
  );

  it('shows one page of keys and says how many there are in all', () => {
    renderTab({ accessKeys: overOnePage });

    expect({
      rows: screen.getAllByTestId('access-key-row').length,
      range: screen.getByTestId('listing-pager-range').textContent,
    }).toStrictEqual({
      rows: KEYS_PAGE_SIZE,
      range: `Showing 1–${KEYS_PAGE_SIZE} of ${KEYS_PAGE_SIZE + 1}`,
    });
  });

  it('shows the newest key on the first page, wherever the API lists it', () => {
    const newest = key({
      id: 'newest',
      keyName: 'newest key',
      createdAt: '2027-01-01T00:00:00Z',
    });

    renderTab({ accessKeys: [...overOnePage, newest] });

    expect(screen.getAllByTestId('access-key-row')[0]).toHaveTextContent('newest key');
  });

  it('shows the rest of the keys on the next page', () => {
    renderTab({ accessKeys: overOnePage });

    fireEvent.click(screen.getByTestId('listing-pager-next'));

    expect(screen.getAllByTestId('access-key-row')).toHaveLength(1);
  });

  it('shows no pager when every key fits on one page', () => {
    renderTab({ accessKeys: overOnePage.slice(0, KEYS_PAGE_SIZE) });

    expect(screen.queryByTestId('listing-pager-range')).not.toBeInTheDocument();
  });
});
