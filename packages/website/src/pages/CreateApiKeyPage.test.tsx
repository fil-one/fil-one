import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { seedPermissions } from '../lib/test-permissions.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));

// Every test here is about a region serving the `iam` access model.
vi.mock('../lib/access-model.js', () => ({ supportsIamMethods: () => true }));

const createAccessKey = vi.hoisted(() => vi.fn());
vi.mock('../lib/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api.js')>()),
  createAccessKey,
}));

import { CreateApiKeyPage } from './CreateApiKeyPage.js';

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedPermissions(qc);
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <CreateApiKeyPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('CreateApiKeyPage — on an iam region', () => {
  it('hides the Scope by bucket advice for a personal key', async () => {
    renderPage();
    expect(await screen.findByText('Follows the bucket policies')).toBeInTheDocument();
    expect(screen.queryByText('Scope by bucket')).not.toBeInTheDocument();
  });

  it('shows Scope by bucket once Service key is chosen', async () => {
    renderPage();
    fireEvent.click(await screen.findByLabelText(/Service key/));
    expect(await screen.findByText('Scope by bucket')).toBeInTheDocument();
  });
});

describe('CreateApiKeyPage — a submit with something missing', () => {
  it('keeps the create button enabled on an empty form', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: 'Create API key' })).toBeEnabled();
  });

  it('shows no missing-field error before the first submit', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Create API key' });
    expect(screen.queryByText('Enter a key name.')).not.toBeInTheDocument();
  });

  // Each case leaves one field empty, on a form that is otherwise complete
  const MISSING_FIELDS = [
    {
      field: 'the key name',
      message: 'Enter a key name.',
      focused: () => screen.getByLabelText('Key name'),
      leaveEmpty: () => {},
    },
    {
      field: 'the buckets of a service key scoped to specific buckets',
      message: 'Select at least one bucket.',
      focused: () => screen.getByRole('group', { name: 'Which buckets can this key access?' }),
      leaveEmpty: () => {
        fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'any-key' } });
        fireEvent.click(screen.getByLabelText(/Service key/));
        fireEvent.click(screen.getByRole('radio', { name: 'Specific buckets' }));
      },
    },
    {
      field: 'the date of a custom expiry',
      message: 'Pick an expiry date.',
      focused: () => screen.getByLabelText('Custom expiration date'),
      leaveEmpty: () => {
        fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'any-key' } });
        fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
      },
    },
  ];

  async function submitWithout(leaveEmpty: () => void) {
    renderPage();
    await screen.findByRole('button', { name: 'Create API key' });
    leaveEmpty();
    fireEvent.click(screen.getByRole('button', { name: 'Create API key' }));
  }

  it.each(MISSING_FIELDS)('says under the field that $field is missing', async (missing) => {
    await submitWithout(missing.leaveEmpty);

    expect(await screen.findByText(missing.message)).toBeInTheDocument();
  });

  it.each(MISSING_FIELDS)('focuses the field when $field is missing', async (missing) => {
    await submitWithout(missing.leaveEmpty);

    expect(missing.focused()).toHaveFocus();
  });

  it.each(MISSING_FIELDS)('sends nothing when $field is missing', async (missing) => {
    createAccessKey.mockClear();
    await submitWithout(missing.leaveEmpty);

    expect(createAccessKey).not.toHaveBeenCalled();
  });

  it('focuses the key name when it holds a character the name does not allow', async () => {
    await submitWithout(() => {
      // A slash is not allowed in a key name
      fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'any/key' } });
    });

    expect(screen.getByLabelText('Key name')).toHaveFocus();
  });

  it('focuses the key name when it is not allowed and the custom date is missing too', async () => {
    await submitWithout(() => {
      // A slash is not allowed in a key name
      fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'any/key' } });
      fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    });

    expect(screen.getByLabelText('Key name')).toHaveFocus();
  });

  function uncheckEveryPermission() {
    fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'any-key' } });
    fireEvent.click(screen.getByLabelText(/Service key/));
    for (const box of screen.getAllByRole('checkbox', { checked: true })) fireEvent.click(box);
  }

  it('focuses the permissions when a service key has none', async () => {
    await submitWithout(uncheckEveryPermission);

    expect(screen.getByRole('group', { name: 'What can this key do?' })).toHaveFocus();
  });

  it('focuses the permissions when a service key has none and its buckets are missing too', async () => {
    await submitWithout(() => {
      uncheckEveryPermission();
      fireEvent.click(screen.getByRole('radio', { name: 'Specific buckets' }));
    });

    expect(screen.getByRole('group', { name: 'What can this key do?' })).toHaveFocus();
  });
});
