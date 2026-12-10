import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

// The Buckets link is the router's; a plain anchor stands in for it here.
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

import { S3Region, supportsBucketManagement } from '@filone/shared';

import { BucketPrerequisite, ConnectionDetailsTab } from './ConnectionDetailsTab.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';

/** CopyButton reports through a toast, so the tab renders inside its provider. */
function renderTab() {
  return render(
    <ToastProvider>
      <ConnectionDetailsTab />
    </ToastProvider>,
  );
}

describe('ConnectionDetailsTab', () => {
  it('offers each client as a tab in one Connect section', () => {
    renderTab();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toStrictEqual([
      'AWS CLI',
      'Python',
      'Node.js',
      'Go',
    ]);
  });

  it('gives AI agent instructions a section of their own, outside the client tabs', () => {
    renderTab();

    const section = screen
      .getByRole('heading', { name: 'Use with an AI agent' })
      .closest('section');
    expect(section).not.toBeNull();
    expect(within(section!).queryByRole('tab')).not.toBeInTheDocument();
    expect(within(section!).getByText("Add to your agent's instructions")).toBeVisible();
  });

  it('links the AI agent section to the docs guide', () => {
    renderTab();

    const section = screen
      .getByRole('heading', { name: 'Use with an AI agent' })
      .closest('section');
    expect(within(section!).getByRole('link', { name: 'View guide' })).toHaveAttribute(
      'href',
      'https://docs.filone.com/sdk/ai-agents',
    );
  });

  it('shows the same two steps for the client in view', () => {
    renderTab();

    expect(screen.getByText('Configure the CLI')).toBeInTheDocument();
    expect(screen.getByText('Upload a file')).toBeInTheDocument();
  });

  // The CLI set-up ends at a prompt for the keys, so both places that show it
  // say what to type there.
  it('explains the key prompt in the AWS CLI tab and in the agent steps', () => {
    renderTab();

    expect(screen.getAllByText(/asks for your Access Key ID and Secret Access Key/)).toHaveLength(
      2,
    );
  });

  it('says once, before the code, that a bucket comes from Buckets', () => {
    renderTab();

    expect(screen.getByRole('link', { name: 'Buckets' })).toHaveAttribute('href', '/buckets');
  });

  it('lists the connection facts without a Credentials row', () => {
    renderTab();

    expect(screen.queryByText('Credentials')).not.toBeInTheDocument();
  });
});

describe('BucketPrerequisite', () => {
  it.each([
    ['allows creating a bucket over S3', true],
    ['does not allow it', false],
  ] as const)('points at the CLI step only when the region %s', (_case, allowed) => {
    const region = Object.values(S3Region).find(
      (candidate) => supportsBucketManagement(candidate) === allowed,
    );
    if (!region) throw new Error('No region of this kind to test with');
    render(<BucketPrerequisite region={region} />);

    expect(screen.queryByText(/AWS CLI/) !== null).toBe(allowed);
  });
});
