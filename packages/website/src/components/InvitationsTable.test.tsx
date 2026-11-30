import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OrgRole } from '@filone/shared';
import type { InvitationSummary } from '@filone/shared';

import { InvitationsTable } from './InvitationsTable.js';

/** A `matchMedia` that matches every query, so `BELOW_SM_QUERY` reports a phone. */
function stubPhoneViewport() {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const INVITATION: InvitationSummary = {
  inviteId: 'any-invite',
  email: 'any@example.com',
  role: OrgRole.Admin,
  invitedBy: 'any-user',
  createdAt: '2026-01-01T00:00:00Z',
  expiresAt: '2026-01-08T00:00:00Z',
  status: 'pending',
  expired: false,
};

describe('InvitationsTable at phone width', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { shown: 'role', text: 'Admin' },
    { shown: 'status', text: 'Waiting' },
  ])('shows the $shown once, in the email cell', ({ text }) => {
    stubPhoneViewport();
    render(<InvitationsTable invitations={[INVITATION]} mayManageTarget={() => true} />);

    const emailCell = screen.getByText(INVITATION.email).closest('td');
    const cells = screen.getAllByText(text).map((badge) => badge.closest('td'));
    expect(cells).toStrictEqual([emailCell]);
  });

  it.each([
    { action: 'Resend', name: `Resend invitation to ${INVITATION.email}` },
    { action: 'Revoke', name: `Revoke invitation for ${INVITATION.email}` },
  ])('shows $action once, in the email cell', ({ name }) => {
    stubPhoneViewport();
    render(
      <InvitationsTable
        // A failed send is what offers Resend.
        invitations={[{ ...INVITATION, lastSendFailed: true }]}
        mayManageTarget={() => true}
        onResend={() => {}}
        onRevoke={() => {}}
      />,
    );

    const emailCell = screen.getByText(INVITATION.email).closest('td');
    const cells = screen.getAllByRole('button', { name }).map((button) => button.closest('td'));
    expect(cells).toStrictEqual([emailCell]);
  });
});
