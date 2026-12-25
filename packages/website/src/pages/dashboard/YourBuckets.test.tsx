import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Bucket } from '@filone/shared';

const mockApiRequest = vi.fn();

vi.mock('../../lib/api.js', () => ({
  apiRequest: (...a: unknown[]) => mockApiRequest(...a),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

import { YourBuckets } from './YourBuckets.js';

const ANY_BUCKET: Bucket = {
  bucketName: 'any-bucket',
  region: 'eu-west-1',
  createdAt: '2026-01-01T00:00:00Z',
  isPublic: false,
};

function renderBuckets({ analytics }: { analytics: () => Promise<unknown> }) {
  mockApiRequest.mockImplementation((path: string) =>
    path === '/buckets' ? Promise.resolve({ buckets: [ANY_BUCKET] }) : analytics(),
  );
  // Retries off, so a failed size request settles at once.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <YourBuckets totalCount={1} />
    </QueryClientProvider>,
  );
}

beforeEach(() => vi.clearAllMocks());

describe('YourBuckets row', () => {
  it('shows only the name, region, size and object count, with no creation date', async () => {
    renderBuckets({ analytics: () => Promise.resolve({ bytesUsed: 2_000, objectCount: 3 }) });

    await screen.findByText(/3 objects/);
    // The whole row's text, so a date or a stray separator would fail this.
    expect(screen.getByRole('listitem')).toHaveTextContent(
      /^any-bucketEurope \(France\)2 KB · 3 objects$/,
    );
  });

  it('shows no separator while the size loads', async () => {
    // Never settles, so the size stays loading.
    renderBuckets({ analytics: () => new Promise(() => {}) });

    const row = await screen.findByRole('listitem');
    expect(within(row).getByLabelText('Loading storage for any-bucket')).toBeInTheDocument();
    expect(row).toHaveTextContent(/^any-bucketEurope \(France\)$/);
  });
});
