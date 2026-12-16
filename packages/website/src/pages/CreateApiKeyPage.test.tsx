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

  it('says under the field that the key name is missing, focuses it, and sends nothing', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create API key' }));

    expect(await screen.findByText('Enter a key name.')).toBeInTheDocument();
    expect(screen.getByLabelText('Key name')).toHaveFocus();
    expect(createAccessKey).not.toHaveBeenCalled();
  });

  it('says the expiry date is missing when Custom is chosen without one, and sends nothing', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'any-key' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create API key' }));

    expect(await screen.findByText('Pick an expiry date.')).toBeInTheDocument();
    expect(screen.getByLabelText('Custom expiration date')).toHaveFocus();
    expect(createAccessKey).not.toHaveBeenCalled();
  });
});
