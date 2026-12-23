import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { OrgRole, ROLE_PERMISSIONS, S3_REGION } from '@filone/shared';
import type { MeResponse } from '@filone/shared';

import { queryKeys } from '../lib/query-client.js';
import { seedPermissions } from '../lib/test-permissions.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';

const mockApiRequest = vi.fn();
const mockNavigate = vi.fn();

vi.mock('../lib/api.js', async () => ({
  ...(await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js')),
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}));

import { CreateBucketPage } from './CreateBucketPage.js';

const BUCKET = 'my-bucket';

function renderPage(
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  me: Partial<MeResponse> = {},
) {
  seedPermissions(qc, OrgRole.Owner, me);
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <CreateBucketPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function toggleAdvancedSettings() {
  fireEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
}

function getBucketRequestBody() {
  const call = mockApiRequest.mock.calls.find(
    ([path, init]) => path === '/buckets' && init?.method === 'POST',
  );
  return call && JSON.parse(call[1].body);
}

beforeEach(() => {
  mockNavigate.mockReset();
  mockApiRequest.mockReset();
  mockApiRequest.mockResolvedValue({ bucket: { bucketName: BUCKET } });
});

describe('CreateBucketPage — advanced settings', () => {
  it('hides the object settings while Advanced settings is closed', () => {
    renderPage();

    expect(screen.queryByRole('switch', { name: 'Versioning' })).not.toBeInTheDocument();
  });

  it('shows the object settings once Advanced settings is opened', () => {
    renderPage();

    toggleAdvancedSettings();

    expect(screen.getByRole('switch', { name: 'Versioning' })).toBeInTheDocument();
  });

  it('names versioning in the summary after Advanced settings is closed with it on', () => {
    renderPage();
    toggleAdvancedSettings();
    fireEvent.click(screen.getByRole('switch', { name: 'Versioning' }));

    toggleAdvancedSettings();

    expect(screen.getByRole('button', { name: /Advanced settings/ })).toHaveTextContent(
      'Versioning on',
    );
  });

  it('creates the bucket with versioning on after Advanced settings is closed', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    toggleAdvancedSettings();
    fireEvent.click(screen.getByRole('switch', { name: 'Versioning' }));
    toggleAdvancedSettings();

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    await waitFor(() => expect(getBucketRequestBody()).toMatchObject({ versioning: true }));
  });

  it('creates the bucket with versioning off when Advanced settings is never opened', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    await waitFor(() =>
      expect(getBucketRequestBody()).toMatchObject({
        bucketName: BUCKET,
        versioning: false,
        lock: false,
      }),
    );
  });
});

describe('CreateBucketPage — a name that is already taken', () => {
  // What apiRequest throws for the backend's 409 on a held name.
  const takenNameError = Object.assign(new Error(`Bucket "${BUCKET}" already exists`), {
    status: 409,
  });

  it('shows the taken name under the name field when the create call answers 409', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(await screen.findByText('This name is already taken. Try another.')).toBeInTheDocument();
    expect(screen.getByLabelText('Bucket name')).toHaveAttribute('aria-invalid', 'true');
  });

  it('puts the cursor back in the name field when the create call answers 409', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    await screen.findByText('This name is already taken. Try another.');
    expect(screen.getByLabelText('Bucket name')).toHaveFocus();
  });

  // The local format check accepts a taken name, so a blur re-running it must not clear
  // what the server said.
  it('keeps the taken-name error when the name field loses focus unchanged', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
    await screen.findByText('This name is already taken. Try another.');

    fireEvent.blur(screen.getByLabelText('Bucket name'));

    expect(screen.getByText('This name is already taken. Try another.')).toBeInTheDocument();
  });

  it('shows the taken-name error again when the name is edited back to the taken one', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    const field = screen.getByLabelText('Bucket name');
    fireEvent.change(field, { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
    await screen.findByText('This name is already taken. Try another.');
    fireEvent.change(field, { target: { value: 'any-other-name' } });

    fireEvent.change(field, { target: { value: BUCKET } });

    expect(screen.getByText('This name is already taken. Try another.')).toBeInTheDocument();
  });

  // Names are unique within a region, so a name taken in one may be free in another.
  it('clears the taken-name error when another region is picked', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
    await screen.findByText('This name is already taken. Try another.');

    fireEvent.click(screen.getByRole('button', { name: /^Region/ }));
    const otherRegion = (await screen.findAllByRole('option')).find(
      (option) => option.getAttribute('aria-selected') === 'false',
    );
    fireEvent.click(otherRegion!);

    expect(screen.queryByText('This name is already taken. Try another.')).not.toBeInTheDocument();
  });

  it('shows the taken-name error again when the region that refused the name is picked back', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
    await screen.findByText('This name is already taken. Try another.');

    fireEvent.click(screen.getByRole('button', { name: /^Region/ }));
    const options = await screen.findAllByRole('option');
    const refusingRegion = options.find(
      (option) => option.getAttribute('aria-selected') === 'true',
    );
    const otherRegion = options.find((option) => option.getAttribute('aria-selected') === 'false');
    fireEvent.click(otherRegion!);
    fireEvent.click(screen.getByRole('button', { name: /^Region/ }));
    fireEvent.click(
      (await screen.findAllByRole('option')).find(
        (option) => option.dataset.region === refusingRegion!.dataset.region,
      )!,
    );

    expect(screen.getByText('This name is already taken. Try another.')).toBeInTheDocument();
  });

  it('clears the taken-name error once the name is edited', async () => {
    mockApiRequest.mockRejectedValue(takenNameError);
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
    await screen.findByText('This name is already taken. Try another.');

    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: 'any-other-name' } });

    expect(screen.queryByText('This name is already taken. Try another.')).not.toBeInTheDocument();
  });
});

describe('CreateBucketPage — a bucket created without its settings', () => {
  // What apiRequest throws for the backend's 500 when the bucket exists but its
  // versioning or object lock settings could not be applied.
  const configurationError = Object.assign(new Error('any configuration message'), {
    status: 500,
    code: 'BUCKET_CONFIGURATION_FAILED',
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function submitBucket() {
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
  }

  it('keeps the message open for 12 seconds instead of the default 4', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockApiRequest.mockRejectedValue(configurationError);
    renderPage();
    submitBucket();
    await screen.findByText('any configuration message');

    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(screen.getByText('any configuration message')).toBeInTheDocument();

    // The last second starts the toast's fade-out, and it leaves once that has played.
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.queryByText('any configuration message')).not.toBeInTheDocument();
  });

  // The bucket exists, so the console refreshes what a successful create refreshes.
  it.each([
    ['the bucket list', queryKeys.buckets],
    ['usage', queryKeys.usage],
  ])('refreshes %s', async (_name, queryKey) => {
    mockApiRequest.mockRejectedValue(configurationError);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(queryKey, {});
    renderPage(qc);

    submitBucket();

    await screen.findByText('any configuration message');
    expect(qc.getQueryState(queryKey)).toMatchObject({ isInvalidated: true });
  });
});

describe('CreateBucketPage — an empty name', () => {
  it('asks for a name under the field when Create bucket is pressed', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(screen.getByText('Enter a bucket name.')).toBeInTheDocument();
  });

  it('puts the cursor in the name field when Create bucket is pressed', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(screen.getByLabelText('Bucket name')).toHaveFocus();
  });

  it('sends no create request when Create bucket is pressed', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe('CreateBucketPage — a name the format check refuses', () => {
  it('puts the cursor back in the name field when Create bucket is pressed', () => {
    renderPage();
    // Two characters, under the three the format allows.
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: 'ab' } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(screen.getByLabelText('Bucket name')).toHaveFocus();
  });
});

describe('CreateBucketPage — while the bucket is being created', () => {
  beforeEach(() => {
    mockApiRequest.mockReturnValue(new Promise(() => {}));
  });

  it('keeps the name read-only', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(screen.getByLabelText('Bucket name')).toHaveAttribute('readonly');
  });

  it('disables the region picker', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(screen.getByRole('button', { name: /^Region/ })).toBeDisabled();
  });
});

describe('CreateBucketPage — the creating modal', () => {
  const NEW_BUCKET_DETAILS = { bucket: { bucketName: BUCKET, versioning: false } };
  const BUCKET_KEYS = { keys: [{ id: 'any-key' }] };

  /**
   * Answers the create after `createMs` (rejecting with `createError` when given), and the
   * new bucket page's reads after `pageMs` more.
   */
  function answerRequests({
    createMs,
    pageMs = 0,
    createError,
  }: {
    createMs: number;
    pageMs?: number;
    createError?: Error;
  }) {
    const after = <T,>(ms: number, value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    mockApiRequest.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/buckets' && init?.method === 'POST') {
        return createError
          ? new Promise((_, reject) => setTimeout(() => reject(createError), createMs))
          : after(createMs, { bucket: { bucketName: BUCKET } });
      }
      if (path.startsWith('/access-keys')) return after(pageMs, BUCKET_KEYS);
      return after(pageMs, NEW_BUCKET_DETAILS);
    });
  }

  function submitBucket() {
    fireEvent.change(screen.getByLabelText('Bucket name'), { target: { value: BUCKET } });
    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));
  }

  function getRequestedPaths() {
    return mockApiRequest.mock.calls.map(([path]) => path as string);
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens the new bucket without showing the modal when the create answers within 400ms', async () => {
    answerRequests({ createMs: 300 });
    renderPage();
    submitBucket();

    await act(() => vi.advanceTimersByTimeAsync(399));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows the creating modal when the create is still out after 400ms', async () => {
    answerRequests({ createMs: 5_000 });
    renderPage();
    submitBucket();

    await act(() => vi.advanceTimersByTimeAsync(400));

    expect(await screen.findByRole('dialog', { name: 'Creating your bucket' })).toBeInTheDocument();
  });

  it('says the create is taking longer than usual after 4 seconds', async () => {
    answerRequests({ createMs: 10_000 });
    renderPage();
    submitBucket();

    await act(() => vi.advanceTimersByTimeAsync(4_000));

    expect(screen.getByRole('status')).toHaveTextContent(
      'This is taking a little longer than usual.',
    );
  });

  it('sends one create request when Create bucket is pressed twice', async () => {
    answerRequests({ createMs: 5_000 });
    renderPage();
    submitBucket();

    fireEvent.click(screen.getByRole('button', { name: 'Create bucket' }));

    expect(getRequestedPaths().filter((path) => path === '/buckets')).toHaveLength(1);
  });

  it('marks the button busy while the create is out', () => {
    answerRequests({ createMs: 5_000 });
    renderPage();

    submitBucket();

    expect(screen.getByRole('button', { name: 'Create bucket' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('shows no spinner on the button while the create is out', () => {
    answerRequests({ createMs: 5_000 });
    renderPage();

    submitBucket();

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('loads the new bucket and the keys that reach it before opening its page', async () => {
    answerRequests({ createMs: 100, pageMs: 600 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPage(qc);
    submitBucket();

    // The page's reads answer at 700ms, inside the modal that opened at 400ms
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());

    expect({
      bucket: qc.getQueryData(queryKeys.bucket(BUCKET, S3_REGION)),
      keys: qc.getQueryData(queryKeys.bucketAccessKeys(BUCKET, S3_REGION)),
    }).toStrictEqual({ bucket: NEW_BUCKET_DETAILS, keys: BUCKET_KEYS });
  });

  it('replaces what is cached from a deleted bucket of the same name', async () => {
    answerRequests({ createMs: 100, pageMs: 600 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Still fresh: a bucket of this name was deleted moments before
    qc.setQueryData(queryKeys.bucket(BUCKET, S3_REGION), {
      bucket: { bucketName: BUCKET, versioning: true },
    });
    qc.setQueryData(queryKeys.bucketAccessKeys(BUCKET, S3_REGION), { keys: [] });
    renderPage(qc);
    submitBucket();

    await act(() => vi.advanceTimersByTimeAsync(1_500));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());

    expect({
      bucket: qc.getQueryData(queryKeys.bucket(BUCKET, S3_REGION)),
      keys: qc.getQueryData(queryKeys.bucketAccessKeys(BUCKET, S3_REGION)),
    }).toStrictEqual({ bucket: NEW_BUCKET_DETAILS, keys: BUCKET_KEYS });
  });

  it('fills in the new bucket as empty without asking for its objects or usage', async () => {
    answerRequests({ createMs: 100 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPage(qc);
    submitBucket();

    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());

    expect({
      usage: qc.getQueryData(queryKeys.bucketAnalytics(BUCKET, S3_REGION)),
      objects: qc.getQueryData(
        queryKeys.objectsPage({
          bucketName: BUCKET,
          region: S3_REGION,
          prefix: '',
          search: '',
          cursor: null,
        }),
      ),
      requested: getRequestedPaths(),
    }).toStrictEqual({
      usage: { objectCount: 0, bytesUsed: 0 },
      objects: { versions: [], folders: [] },
      requested: [
        '/buckets',
        `/buckets/${BUCKET}?region=${S3_REGION}`,
        `/access-keys?bucket=${BUCKET}&region=${S3_REGION}`,
      ],
    });
  });

  it('opens the new bucket after 1.5 seconds when its page is still loading', async () => {
    answerRequests({ createMs: 100, pageMs: 60_000 });
    renderPage();
    submitBucket();

    await act(() => vi.advanceTimersByTimeAsync(1_599));
    expect(mockNavigate).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(400));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
  });

  it('leaves the user where they went when they left the page during the create', async () => {
    answerRequests({ createMs: 300 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedPermissions(qc);
    // The toasts outlive the page, as they do in the app
    const renderApp = (page: ReactNode) => (
      <QueryClientProvider client={qc}>
        <ToastProvider>{page}</ToastProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(renderApp(<CreateBucketPage />));
    submitBucket();

    rerender(renderApp(<p>Any other page</p>));
    await act(() => vi.advanceTimersByTimeAsync(1_000));

    expect(screen.getByText('Bucket created successfully')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('does not ask for the keys of a role that may not list them', async () => {
    answerRequests({ createMs: 100 });
    renderPage(undefined, {
      // Without keys.manage_own the server refuses the list
      permissions: ROLE_PERMISSIONS[OrgRole.Owner].filter(
        (permission) => permission !== 'keys.manage_own',
      ),
    });
    submitBucket();

    await waitFor(() => expect(mockNavigate).toHaveBeenCalled());

    expect(getRequestedPaths()).not.toContainEqual(expect.stringMatching(/^\/access-keys/));
  });

  it('puts the cursor back in the name field once the modal closes on a taken name', async () => {
    answerRequests({
      createMs: 1_000,
      createError: Object.assign(new Error('any conflict message'), { status: 409 }),
    });
    renderPage();
    submitBucket();
    await act(() => vi.advanceTimersByTimeAsync(400));
    await screen.findByRole('dialog');

    await act(() => vi.advanceTimersByTimeAsync(1_000));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText('Bucket name')).toHaveFocus());
  });
});
