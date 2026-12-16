import { OrgRole } from '@filone/shared';
import type { InvitationSummary } from '@filone/shared';

import { clsx } from 'clsx';

import { Badge } from './Badge';
import { Button } from './Button';
import { Table } from './Table/Table';
import type { SkeletonColumn } from './Table/TableSkeleton';
import { formatDate } from '../lib/time.js';
import { BELOW_SM_QUERY, useMediaQuery } from '../lib/use-media-query.js';
import { ROLE_LABELS } from '../lib/use-member-scope.js';

/**
 * What is wrong with an invitation, when something is.
 *
 * Both states are live rows that nobody can act on for different reasons, and
 * the remedy is the same — invite the address again, which replaces the row —
 * so they are told apart rather than collapsed into "pending". `expired` is
 * computed by the server from `expiresAt`, so the two halves of the product
 * cannot disagree about whether a link still works.
 */
function InvitationStatus({ invitation }: { invitation: InvitationSummary }) {
  if (invitation.expired) {
    return (
      <Badge color="grey" size="sm" data-testid="invitation-expired">
        Expired
      </Badge>
    );
  }
  if (invitation.lastSendFailed) {
    return (
      <Badge color="amber" size="sm" dot data-testid="invitation-undelivered">
        Not delivered
      </Badge>
    );
  }
  return (
    <Badge color="blue" size="sm" dot>
      Waiting
    </Badge>
  );
}

/**
 * The columns, shared with the loading skeleton so the placeholder drops the
 * same column at the same breakpoint as the table it stands in for.
 */
export const INVITATION_COLUMNS: SkeletonColumn[] = [
  { label: 'Email' },
  // Below `sm` the role and status sit under the email instead (see `InvitationsTable`).
  { label: 'Role', className: 'hidden sm:table-cell' },
  { label: 'Status', className: 'hidden sm:table-cell' },
  { label: 'Expires', className: 'hidden md:table-cell' },
];

export type InvitationsTableProps = {
  invitations: InvitationSummary[];
  /** Whether the caller may revoke an invitation for this role. */
  mayManageTarget: (targetRole: string) => boolean;
  onRevoke?: (invitation: InvitationSummary) => void;
  /**
   * Send the invitation again, offered only on a row whose last send failed.
   * Re-inviting replaces the row rather than adding a second, so this is the
   * same call the invite form makes.
   */
  onResend?: (invitation: InvitationSummary) => void;
  /**
   * The invitations a revoke is in flight for. A set rather than one id, so a
   * second revoke does not re-arm the button on the first.
   */
  pendingInviteIds?: ReadonlySet<string>;
};

const NONE_PENDING: ReadonlySet<string> = new Set();

/**
 * Every invitation this org is still waiting on.
 *
 * Only pending rows arrive here — accepted and revoked invitations leave the
 * list — so the question each row answers is why nobody has joined yet.
 */
export function InvitationsTable({
  invitations,
  mayManageTarget,
  onRevoke,
  onResend,
  pendingInviteIds = NONE_PENDING,
}: InvitationsTableProps) {
  const canRevoke = (invitation: InvitationSummary) =>
    Boolean(onRevoke) && mayManageTarget(invitation.role);
  // Only a row that failed to send: a delivered invitation nobody has answered
  // is waiting, not broken, and re-sending it would replace a live token for no
  // reason.
  const canResend = (invitation: InvitationSummary) =>
    Boolean(onResend) && Boolean(invitation.lastSendFailed) && mayManageTarget(invitation.role);
  const showActions = invitations.some((i) => canRevoke(i) || canResend(i));
  // Picks the one place the role, status and actions render: their own columns,
  // or under the email below `sm`, where an actions column would squeeze the
  // email to a few characters.
  const isPhone = useMediaQuery(BELOW_SM_QUERY);

  return (
    <Table>
      <Table.Header>
        <Table.Row>
          {INVITATION_COLUMNS.map(({ label, className }) => (
            <Table.Head key={label} className={className}>
              {label}
            </Table.Head>
          ))}
          {showActions && !isPhone && (
            <Table.Head>
              <span className="sr-only">Actions</span>
            </Table.Head>
          )}
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {invitations.map((invitation) => (
          <Table.Row
            key={invitation.inviteId}
            data-testid="invitation-row"
            data-invite-id={invitation.inviteId}
            aria-busy={pendingInviteIds.has(invitation.inviteId) || undefined}
          >
            {/* Below `sm`, `w-full max-w-0` lets the cell take the row's spare
                width and no more, so a long email truncates instead of pushing
                the actions past the card's edge. */}
            <Table.Cell className="w-full max-w-0 sm:w-auto sm:max-w-none">
              <p className="truncate text-xs font-medium text-zinc-900" title={invitation.email}>
                {invitation.email}
              </p>
              <p className="text-xs text-zinc-500">Invited {formatDate(invitation.createdAt)}</p>
              {isPhone && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <InvitationRoleBadge role={invitation.role} />
                  <InvitationStatus invitation={invitation} />
                </div>
              )}
              {isPhone && (canResend(invitation) || canRevoke(invitation)) && (
                <div className="mt-2">
                  <InvitationActions
                    invitation={invitation}
                    pending={pendingInviteIds.has(invitation.inviteId)}
                    onResend={canResend(invitation) ? onResend : undefined}
                    onRevoke={canRevoke(invitation) ? onRevoke : undefined}
                  />
                </div>
              )}
            </Table.Cell>

            <Table.Cell className="hidden sm:table-cell">
              {!isPhone && <InvitationRoleBadge role={invitation.role} />}
            </Table.Cell>

            <Table.Cell className="hidden sm:table-cell">
              {!isPhone && <InvitationStatus invitation={invitation} />}
            </Table.Cell>

            <Table.Cell className="hidden md:table-cell text-xs text-zinc-500">
              {formatDate(invitation.expiresAt)}
            </Table.Cell>

            {showActions && !isPhone && (
              <Table.Cell className="text-right">
                <InvitationActions
                  invitation={invitation}
                  pending={pendingInviteIds.has(invitation.inviteId)}
                  onResend={canResend(invitation) ? onResend : undefined}
                  onRevoke={canRevoke(invitation) ? onRevoke : undefined}
                  className="justify-end"
                />
              </Table.Cell>
            )}
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
}

type InvitationActionsProps = {
  invitation: InvitationSummary;
  pending: boolean;
  onResend?: (invitation: InvitationSummary) => void;
  onRevoke?: (invitation: InvitationSummary) => void;
  className?: string;
};

function InvitationActions({
  invitation,
  pending,
  onResend,
  onRevoke,
  className,
}: InvitationActionsProps) {
  return (
    <div className={clsx('flex gap-1', className)}>
      {/* Visible rather than behind an overflow menu: the row's own status
          says the send failed, and the fix for it belongs beside the problem
          rather than one click away. */}
      {onResend && (
        <Button
          variant="ghost"
          size="sm"
          disabled={pending}
          aria-label={`Resend invitation to ${invitation.email}`}
          onClick={() => onResend(invitation)}
        >
          Resend
        </Button>
      )}
      {onRevoke && (
        <Button
          variant="tertiary"
          size="sm"
          disabled={pending}
          aria-label={`Revoke invitation for ${invitation.email}`}
          onClick={() => onRevoke(invitation)}
        >
          Revoke
        </Button>
      )}
    </div>
  );
}

function InvitationRoleBadge({ role }: { role: OrgRole }) {
  return (
    <Badge color={role === OrgRole.Owner ? 'blue' : 'grey'} size="sm">
      {ROLE_LABELS[role] ?? role}
    </Badge>
  );
}
