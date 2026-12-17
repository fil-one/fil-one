import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { StatusBanners, type StatusBannersProps } from './SidebarStatusBanners.js';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const TB = 1_000_000_000_000;

/** A trial well under both caps; each test sets only the figures it is about. */
function trial(overrides: Partial<StatusBannersProps> = {}): StatusBannersProps {
  return {
    collapsed: false,
    isTrialing: true,
    trialDays: 12,
    trialEndsLabel: undefined,
    storageUsed: 0,
    storagePct: 10,
    storageLimitBytes: TB,
    egressUsed: 0,
    egressPct: 10,
    egressLimitBytes: 2 * TB,
    limitsKnown: true,
    graceDays: null,
    graceEndsLabel: undefined,
    isPastDue: false,
    isInactive: false,
    showTestIds: false,
    ...overrides,
  };
}

describe('SidebarStatusBanners, the trial line', () => {
  it('names the fuller cap in words once it nears the limit', () => {
    render(<StatusBanners {...trial({ storagePct: 50, egressPct: 82 })} />);

    expect(screen.getByText(/· Egress 82%/)).toBeInTheDocument();
  });

  it('names no cap while both are under the warning', () => {
    render(<StatusBanners {...trial({ storagePct: 79, egressPct: 40 })} />);

    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });
});
