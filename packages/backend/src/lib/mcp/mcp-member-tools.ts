import { OrgRole } from '@filone/shared';
import { baseHandler as createInvitation } from '../../handlers/create-invitation.ts';
import { baseHandler as listInvitations } from '../../handlers/list-invitations.ts';
import { baseHandler as listMembers } from '../../handlers/list-members.ts';
import { baseHandler as removeMember } from '../../handlers/remove-member.ts';
import { baseHandler as revokeInvitation } from '../../handlers/revoke-invitation.ts';
import { baseHandler as updateMemberRole } from '../../handlers/update-member-role.ts';
import { AccessLevel } from '../../middleware/subscription-guard.ts';
import type { ConsoleTool } from './mcp-console-tools.ts';

const ROLE = { type: 'string', enum: Object.values(OrgRole) } as const;

const MEMBER = { type: 'string', description: "The member's userId, from list_members." } as const;

const NO_ARGUMENTS = { type: 'object', properties: {}, additionalProperties: false } as const;

// The member routes run no subscription guard, so read level is the MCP chain's own.
const ACCESS_LEVEL = AccessLevel.Read;

/** Tools that read and change who is in the organization and with which role. */
export const MEMBER_TOOLS: ConsoleTool[] = [
  {
    definition: {
      name: 'list_members',
      title: 'List members',
      description: 'The members of your organization, with the role each holds.',
      inputSchema: NO_ARGUMENTS,
      annotations: { readOnlyHint: true },
    },
    toRouteCall: () => ({
      handler: 'list-members',
      baseHandler: listMembers,
      accessLevel: ACCESS_LEVEL,
    }),
  },
  {
    definition: {
      name: 'list_invitations',
      title: 'List invitations',
      description: 'The invitations to join your organization, with the role each offers.',
      inputSchema: NO_ARGUMENTS,
      annotations: { readOnlyHint: true },
    },
    toRouteCall: () => ({
      handler: 'list-invitations',
      baseHandler: listInvitations,
      accessLevel: ACCESS_LEVEL,
    }),
  },
  {
    definition: {
      name: 'create_invitation',
      title: 'Invite a member',
      description:
        'Email an invitation to join your organization with a role. Whoever accepts it gets ' +
        "that role's access to the organization's buckets.",
      inputSchema: {
        type: 'object',
        properties: {
          email: { type: 'string', description: 'The address to invite.' },
          role: { ...ROLE, description: 'The role they get on accepting.' },
        },
        required: ['email', 'role'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    toRouteCall: (args) => ({
      handler: 'create-invitation',
      baseHandler: createInvitation,
      accessLevel: ACCESS_LEVEL,
      body: { email: args.email, role: args.role },
    }),
  },
  {
    definition: {
      name: 'revoke_invitation',
      title: 'Revoke invitation',
      description: 'Revoke a pending invitation, so nobody can accept it.',
      inputSchema: {
        type: 'object',
        properties: {
          inviteId: { type: 'string', description: 'The inviteId, from list_invitations.' },
        },
        required: ['inviteId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'revoke-invitation',
      baseHandler: revokeInvitation,
      accessLevel: ACCESS_LEVEL,
      pathParameters: { inviteId: String(args.inviteId) },
    }),
    toResult: (_body, args) => ({ revoked: args.inviteId }),
  },
  {
    definition: {
      name: 'update_member_role',
      title: 'Change member role',
      description:
        "Change a member's role, which changes what they can do in every bucket. Access keys " +
        'the new role could not create are deleted; the answer names them.',
      inputSchema: {
        type: 'object',
        properties: {
          userId: MEMBER,
          role: { ...ROLE, description: 'The role to give them.' },
        },
        required: ['userId', 'role'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'update-member-role',
      baseHandler: updateMemberRole,
      accessLevel: ACCESS_LEVEL,
      pathParameters: { userId: String(args.userId) },
      body: { role: args.role },
    }),
  },
  {
    definition: {
      name: 'remove_member',
      title: 'Remove member',
      description:
        'Remove a member from your organization. They lose access to its buckets at once, ' +
        'and their access keys are deleted; the answer names them.',
      inputSchema: {
        type: 'object',
        properties: { userId: MEMBER },
        required: ['userId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'remove-member',
      // A member may remove themself without members.manage.
      handlerChecksPermission: true,
      baseHandler: removeMember,
      accessLevel: ACCESS_LEVEL,
      pathParameters: { userId: String(args.userId) },
    }),
  },
];
