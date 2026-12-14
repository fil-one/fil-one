import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { McpConnectSection } from './McpConnectSection.js';
import { ToastProvider } from '../components/Toast/ToastProvider.js';

/** CopyButton reports through a toast, so the section renders inside its provider. */
function renderSection() {
  return render(
    <ToastProvider>
      <McpConnectSection />
    </ToastProvider>,
  );
}

describe('McpConnectSection', () => {
  // Connection details heads each of its sections at level 3.
  it('heads the section at level 3, like the other Connection details sections', () => {
    renderSection();

    expect(
      screen.getByRole('heading', { level: 3, name: 'Connect an agent with MCP' }),
    ).toBeVisible();
  });

  it('offers each agent as a tab', () => {
    renderSection();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toStrictEqual([
      'Claude Code',
      'Claude',
      'Codex',
      'VS Code',
    ]);
  });

  it('shows this console’s MCP server URL and fills it into the first agent’s command', () => {
    renderSection();

    const url = `${window.location.origin}/api/mcp`;
    expect(screen.getByText(url)).toBeVisible();
    // The command wraps, so its text spans several elements: match the whole <code>.
    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === 'CODE' &&
          element.textContent === `claude mcp add --transport http filone ${url}`,
      ),
    ).toBeVisible();
  });
});
