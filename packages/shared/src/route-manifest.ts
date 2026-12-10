import type { Permission } from './permissions.ts';

/**
 * Every API route, its authentication category, and what it requires of the
 * caller. Declared rather than implied so route coverage is machine-checkable:
 * a backend test walks `packages/backend/src/handlers/` and fails on any
 * handler missing from this manifest, which makes "we forgot to gate the new
 * route" a red build instead of an open door.
 *
 * The manifest is the source of truth for what `authorize()` installs; it does
 * not itself enforce anything.
 */
export type RouteCategory =
  /** Cookie session resolved by `authMiddleware`; carries a requirement below. */
  | 'authenticated'
  /** No session — the Auth0 login round trip. */
  | 'public'
  /** No Middy chain; authenticated by the provider's request signature. */
  | 'webhook'
  /** RAG bearer token resolved by `ragQueryAuthMiddleware`, which bypasses
   * `authMiddleware` entirely on that branch and builds the caller from the key
   * record. That path resolves the key creator's membership itself, so a
   * revoked creator loses the key's authority. The same route still accepts a
   * cookie session when no `Authorization` header is present, and that caller
   * is gated on {@link RouteManifestEntry.cookieRequires}. */
  | 'bearer';

/**
 * What an authenticated route asks of the caller.
 *
 * A {@link Permission} is checked against the caller's role before the handler
 * runs. `'self'` marks routes that only touch the caller's own account —
 * profile, preferences, MFA — and carries no org gate at all, not even a
 * membership check: an authenticated session is the whole requirement, because
 * gating your own password on a role would lock a ReadOnly member out of their
 * own account, and gating it on membership would lock out a user whose
 * membership row is what went wrong. `'in-handler'` marks routes whose
 * permission depends on the request body; the chain gates them on membership
 * and the handler checks the permission against this same registry.
 *
 * `'invite-token'` marks the one route whose caller is, by definition, not yet a
 * member of the org it acts on: accepting an invitation. Its authorization is
 * the single-use token in the body plus a session whose email is the invited
 * address, both checked in the handler, which then marks that address verified;
 * a membership gate in the chain would refuse every invitation there is. Deliberately not `'self'`, which is
 * for routes that touch no org state at all — accepting creates a membership.
 *
 * Two `'in-handler'` routes are membership-only: creating an additional org,
 * and presigning a home for its logo before that org exists. The caller holds
 * no role in the org being made, so there is no permission to check, and the
 * handler checks nothing past the chain's membership gate (the caller's own
 * active org). They are `'in-handler'` rather than `'self'` because `'self'` is
 * for routes with no org gate at all.
 */
export type RouteRequirement = Permission | 'self' | 'in-handler' | 'invite-token';

export interface RouteManifestEntry {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** API Gateway route path, as passed to `addRoute` in sst.config.ts. */
  path: string;
  /** Handler module under `packages/backend/src/handlers/`, without extension. */
  handler: string;
  category: RouteCategory;
  /** Set on `authenticated` routes, absent on every other category. */
  requires?: RouteRequirement;
  /**
   * Set on a route that carries a declared permission AND a second restriction
   * the chain cannot express, because it depends on something the chain has not
   * read: the request body, or the role of the member or invitation the request
   * names. `requires` still says what reaching the route costs; this says the
   * handler narrows it further, so a reader of the manifest is not told the
   * whole gate is in the chain.
   */
  capsInHandler?: boolean;
  /**
   * Set on `bearer` routes, which accept two kinds of caller. The bearer token
   * carries its own authority; a caller arriving with a cookie session instead
   * is an ordinary console user and holds this permission or is refused.
   */
  cookieRequires?: Permission;
  /**
   * Set on the routes whose chain installs `ragAccessMiddleware`. RAG is behind
   * a per-email allowlist while it is in early access, so those routes carry a
   * second gate on top of the role one: the caller reaches the handler from a
   * foundation address or from a row on the allowlist, and is refused
   * otherwise.
   */
  ragAllowlisted?: boolean;
  /**
   * Set on the `authenticated` routes whose `authMiddleware` reads an Auth0
   * access token from `Authorization: Bearer` instead of the session cookies.
   * No credential reaches them that a browser attaches on its own, so they
   * carry no CSRF check.
   */
  bearerToken?: boolean;
}

const MANIFEST = [
  // ── Buckets ──────────────────────────────────────────────────────
  {
    method: 'GET',
    path: '/api/buckets',
    handler: 'list-buckets',
    category: 'authenticated',
    requires: 'buckets.read',
  },
  // ── MCP ──────────────────────────────────────────────────────────
  {
    method: 'POST',
    path: '/api/mcp',
    handler: 'mcp',
    category: 'authenticated',
    requires: 'in-handler',
    bearerToken: true,
  },
  // Streamable HTTP asks a server that offers no event stream to refuse GET with 405.
  {
    method: 'GET',
    path: '/api/mcp',
    handler: 'mcp-get',
    category: 'public',
  },
  {
    method: 'GET',
    path: '/.well-known/oauth-protected-resource/api/mcp',
    handler: 'mcp-resource-metadata',
    category: 'public',
  },
  {
    method: 'POST',
    path: '/api/buckets',
    handler: 'create-bucket',
    category: 'authenticated',
    requires: 'buckets.create',
  },
  {
    method: 'GET',
    path: '/api/buckets/{name}',
    handler: 'get-bucket',
    category: 'authenticated',
    requires: 'buckets.read',
  },
  {
    method: 'DELETE',
    path: '/api/buckets/{name}',
    handler: 'delete-bucket',
    category: 'authenticated',
    requires: 'buckets.delete',
  },
  {
    method: 'GET',
    path: '/api/buckets/{name}/analytics',
    handler: 'get-bucket-analytics',
    category: 'authenticated',
    requires: 'buckets.read',
  },
  // The bucket's policy, on a region serving the `iam` access model. Reading
  // takes the same permission as writing: the document names other members,
  // and a member learns their own reach from the bucket list. The PUT narrows
  // further in the handler: a statement granting a retention or legal-hold
  // write needs `privileged.grant`, which depends on the body.
  {
    method: 'GET',
    path: '/api/buckets/{name}/policy',
    handler: 'get-bucket-policy',
    category: 'authenticated',
    requires: 'buckets.policy_manage',
  },
  {
    method: 'PUT',
    path: '/api/buckets/{name}/policy',
    handler: 'put-bucket-policy',
    category: 'authenticated',
    requires: 'buckets.policy_manage',
    capsInHandler: true,
  },
  {
    method: 'DELETE',
    path: '/api/buckets/{name}/policy',
    handler: 'delete-bucket-policy',
    category: 'authenticated',
    requires: 'buckets.policy_manage',
  },
  {
    method: 'GET',
    path: '/api/buckets/{name}/rag/enabled',
    handler: 'get-bucket-rag-enablement',
    category: 'authenticated',
    requires: 'buckets.read',
    ragAllowlisted: true,
  },
  // Turning indexing on for a bucket is a bucket-configuration write, so it
  // sits with bucket creation rather than with object writes; turning it off
  // discards the index, which is destructive configuration and sits with bucket
  // deletion. The handler branches on the body: `enabled: true` needs
  // `buckets.create`, `enabled: false` needs `buckets.delete`.
  {
    method: 'POST',
    path: '/api/buckets/{name}/rag/enabled',
    handler: 'set-bucket-rag-enablement',
    category: 'authenticated',
    requires: 'in-handler',
    ragAllowlisted: true,
  },
  // Forge regions run Bucket Intelligence on an engine on the Forge appliance.
  // Indexing now is the same bucket-configuration write as turning indexing on;
  // the engine view reads index metadata and sits with the other bucket reads.
  {
    method: 'POST',
    path: '/api/buckets/{name}/rag/sync',
    handler: 'sync-bucket-rag',
    category: 'authenticated',
    requires: 'buckets.create',
    ragAllowlisted: true,
  },
  {
    method: 'GET',
    path: '/api/buckets/{name}/rag/engine',
    handler: 'get-bucket-rag-engine',
    category: 'authenticated',
    requires: 'buckets.read',
    ragAllowlisted: true,
  },

  // ── Objects ──────────────────────────────────────────────────────
  // One route serves all seven presign operations, so the check branches per
  // requested operation next to the existing trial checks:
  //   getObject, headObject, listObjects, listObjectVersions → objects.read
  //   putObject                                              → objects.write
  //   deleteObject                                           → objects.delete
  //   getObjectRetention                                     → objects.read
  // A batch with any denied operation is rejected whole.
  //
  // getObjectRetention reads retention state rather than changing it, and the
  // PRD's auditor path grants exactly that read. A presign that mutates
  // retention or legal hold is a different matter: it is redeemed at the vendor
  // where its use cannot be logged, so if one is ever added it must be gated on
  // an explicit privileged grant rather than on a general object permission.
  {
    method: 'POST',
    path: '/api/presign',
    handler: 'presign',
    category: 'authenticated',
    requires: 'in-handler',
  },
  // Bulk deletion empties a bucket of every object and version, so starting a
  // job is the most destructive object write there is and takes
  // `objects.delete`. Reading a job's progress takes the same permission: the
  // job row is polled by the caller who started the deletion, nothing else
  // links to it, and a role that cannot delete has no reason to watch a
  // deletion run.
  {
    method: 'POST',
    path: '/api/buckets/{name}/bulk-delete',
    handler: 'create-bulk-delete-job',
    category: 'authenticated',
    requires: 'objects.delete',
  },
  {
    method: 'GET',
    path: '/api/bulk-delete-jobs/{jobId}',
    handler: 'get-bulk-delete-job',
    category: 'authenticated',
    requires: 'objects.delete',
  },

  // ── Keys ─────────────────────────────────────────────────────────
  // Listing and revoking are `keys.manage_own`: every role that touches keys at
  // all holds it, and the handler narrows what the caller sees to the keys they
  // created. `keys.manage_all` is what lifts that narrowing, so an Admin sees
  // the org's whole inventory and a Member sees their own. Rows written before
  // `createdBy` existed name no creator and are therefore visible only under
  // `keys.manage_all` — nobody can claim them.
  {
    method: 'GET',
    path: '/api/access-keys',
    handler: 'list-access-keys',
    category: 'authenticated',
    requires: 'keys.manage_own',
  },
  // Minting a key is `keys.create`. The creator-authority cap runs in the
  // handler on top of it: the requested key permissions are intersected with the
  // creator's own, so a key can never carry more than the member minting it.
  // A service-key body on a region serving the `iam` model also takes
  // `keys.create_service`, checked in the handler beside the cap: which check
  // applies depends on the body, which the chain cannot read.
  {
    method: 'POST',
    path: '/api/access-keys',
    handler: 'create-access-key',
    category: 'authenticated',
    requires: 'keys.create',
    capsInHandler: true,
  },
  {
    method: 'DELETE',
    path: '/api/access-keys/{keyId}',
    handler: 'delete-access-key',
    category: 'authenticated',
    requires: 'keys.manage_own',
  },
  // Rotating is a mint, so the gate is `keys.create` rather than the
  // `keys.manage_own` its revoke half would ask for: a role that could not mint
  // the replacement has no business issuing one. Every role holding
  // `keys.create` holds `keys.manage_own` too, so the handler's own-key
  // narrowing still answers for every caller this admits. The creator-authority
  // cap runs in the handler against the permissions the stored key carries.
  {
    method: 'POST',
    path: '/api/access-keys/{keyId}/rotate',
    handler: 'rotate-access-key',
    category: 'authenticated',
    requires: 'keys.create',
    capsInHandler: true,
  },
  {
    method: 'GET',
    path: '/api/rag-api-keys',
    handler: 'list-rag-api-keys',
    category: 'authenticated',
    requires: 'keys.manage_own',
    ragAllowlisted: true,
  },
  // A RAG key carries no permission vocabulary to intersect — it queries the
  // buckets its creator could query — so creation needs no in-handler cap.
  {
    method: 'POST',
    path: '/api/rag-api-keys',
    handler: 'create-rag-api-key',
    category: 'authenticated',
    requires: 'keys.create',
    ragAllowlisted: true,
  },
  {
    method: 'DELETE',
    path: '/api/rag-api-keys/{keyId}',
    handler: 'delete-rag-api-key',
    category: 'authenticated',
    requires: 'keys.manage_own',
    ragAllowlisted: true,
  },

  // ── RAG query ────────────────────────────────────────────────────
  // Dual auth: a bearer token authenticates itself, and the same route falls
  // back to the cookie session when no `Authorization` header is present. The
  // cookie caller is gated like any other read of bucket contents.
  {
    method: 'POST',
    path: '/api/buckets/{name}/query',
    handler: 'query-bucket',
    category: 'bearer',
    cookieRequires: 'buckets.read',
    ragAllowlisted: true,
  },

  // ── Organization ─────────────────────────────────────────────────
  // Rename and ownership transfer. Deletion carries its own permission and gets
  // its own route when it ships.
  {
    method: 'PATCH',
    path: '/api/org',
    handler: 'update-org',
    category: 'authenticated',
    requires: 'org.rename',
  },
  // Owner-only, and the one org action behind a step-up: it is the only verb
  // that can take the caller's own authority away, so a session somebody walked
  // away from must not be enough to move the seat.
  {
    method: 'POST',
    path: '/api/org/transfer',
    handler: 'transfer-ownership',
    category: 'authenticated',
    requires: 'org.transfer',
  },
  // Membership-only: see the `'in-handler'` doc comment above.
  {
    method: 'POST',
    path: '/api/org',
    handler: 'create-org',
    category: 'authenticated',
    requires: 'in-handler',
  },
  // A place to put an org logo before the org it belongs to exists.
  // Membership-only, like create-org.
  {
    method: 'POST',
    path: '/api/org/logo-upload-url',
    handler: 'presign-org-logo',
    category: 'authenticated',
    requires: 'in-handler',
  },

  // ── Members ──────────────────────────────────────────────────────
  // Every role reads the roster: the matrix grants `members.read` to all four,
  // and a member who cannot see who else is in the org cannot tell who to ask
  // for anything.
  {
    method: 'GET',
    path: '/api/org/members',
    handler: 'list-members',
    category: 'authenticated',
    requires: 'members.read',
  },
  // `members.manage` is what reaching these routes costs; the ceiling on the
  // TARGET runs in the handler against the same registry, because the target's
  // role is a row the chain has not read. Touching an Owner — promoting to,
  // demoting from, removing — needs `owners.manage` there.
  {
    method: 'PATCH',
    path: '/api/org/members/{userId}',
    handler: 'update-member-role',
    category: 'authenticated',
    requires: 'members.manage',
    capsInHandler: true,
  },
  // `members.manage` is what removing someone ELSE costs, capped the same way
  // update-member-role's is. A caller targeting their own `userId` is a
  // different verb — leaving — and needs no permission at all: the handler's
  // gate is membership alone, and it waives `members.manage` for that one
  // case rather than the manifest naming a `members.leave` permission
  // nothing else would ever check.
  {
    method: 'DELETE',
    path: '/api/org/members/{userId}',
    handler: 'remove-member',
    category: 'authenticated',
    requires: 'members.manage',
    capsInHandler: true,
  },
  // What the PATCH would revoke, read before it happens. Same gate and same
  // ceiling as the PATCH itself: it names the target's access keys, which
  // nobody who could not change their role has any business reading.
  {
    method: 'GET',
    path: '/api/org/members/{userId}/role-change-preview',
    handler: 'get-role-change-preview',
    category: 'authenticated',
    requires: 'members.manage',
    capsInHandler: true,
  },

  // ── Invitations ──────────────────────────────────────────────────
  // The same split the members routes have: `members.manage` is what reaching
  // these costs, and the ceiling on the ROLE — the one being invited, or the one
  // a pending invitation carries — runs in the handler against the same
  // registry. An Admin cannot invite an Owner, and cannot revoke an Owner
  // invitation either. Listing carries no ceiling: it is one org's own pending
  // invitations, and every caller who reaches it may already manage them.
  {
    method: 'GET',
    path: '/api/org/invitations',
    handler: 'list-invitations',
    category: 'authenticated',
    requires: 'members.manage',
  },
  {
    method: 'POST',
    path: '/api/org/invitations',
    handler: 'create-invitation',
    category: 'authenticated',
    requires: 'members.manage',
    capsInHandler: true,
  },
  {
    method: 'DELETE',
    path: '/api/org/invitations/{inviteId}',
    handler: 'revoke-invitation',
    category: 'authenticated',
    requires: 'members.manage',
    capsInHandler: true,
  },
  // Outside the org gate, and it has to be: the caller is not a member of the
  // inviting org yet, so a membership check here would refuse every invitation
  // there is. The token plus a session whose email matches the invitation is
  // the whole authorization, and neither is something a role can grant.
  {
    method: 'POST',
    path: '/api/invitations/accept',
    handler: 'accept-invitation',
    category: 'authenticated',
    requires: 'invite-token',
  },

  // ── Auth ─────────────────────────────────────────────────────────
  { method: 'GET', path: '/login', handler: 'auth-login', category: 'public' },
  { method: 'GET', path: '/api/auth/callback', handler: 'auth-callback', category: 'public' },
  { method: 'GET', path: '/logout', handler: 'auth-logout', category: 'public' },

  // ── Account ──────────────────────────────────────────────────────
  {
    method: 'GET',
    path: '/api/me',
    handler: 'get-me',
    category: 'authenticated',
    requires: 'self',
  },
  // Self-service profile fields, and only those: renaming the org left this
  // body for PATCH /api/org, because a route mixing a field every member may
  // change with one most may not has no single requirement to declare.
  {
    method: 'PATCH',
    path: '/api/me/profile',
    handler: 'update-profile',
    category: 'authenticated',
    requires: 'self',
  },
  // A place to put a personal avatar before PATCH /api/me/profile persists it.
  // Same shape as the org logo's own presign step, `self` rather than
  // `in-handler` because the caller's own identity is the whole requirement.
  {
    method: 'POST',
    path: '/api/me/avatar-upload-url',
    handler: 'presign-avatar',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'POST',
    path: '/api/me/change-password',
    handler: 'change-password',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'GET',
    path: '/api/me/preferences',
    handler: 'get-preferences',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'PATCH',
    path: '/api/me/preferences',
    handler: 'update-preferences',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'POST',
    path: '/api/me/resend-verification',
    handler: 'resend-verification',
    category: 'authenticated',
    requires: 'self',
  },

  // ── Account deletion ─────────────────────────────────────────────
  // Deleting the account destroys the org, so both steps carry `org.delete`
  // rather than `self`; the FIL-112 stack's isOrgAdmin() gate folded into
  // this declaration when enforcement landed.
  {
    method: 'POST',
    path: '/api/account/deletion',
    handler: 'request-account-deletion',
    category: 'authenticated',
    requires: 'org.delete',
  },
  {
    method: 'POST',
    path: '/api/account/deletion/confirm',
    handler: 'confirm-account-deletion',
    category: 'authenticated',
    requires: 'org.delete',
  },

  // ── MFA ──────────────────────────────────────────────────────────
  {
    method: 'POST',
    path: '/api/mfa/enroll',
    handler: 'enroll-mfa',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'POST',
    path: '/api/mfa/disable',
    handler: 'disable-mfa',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'DELETE',
    path: '/api/mfa/enrollments/{enrollmentId}',
    handler: 'delete-mfa-enrollment',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'POST',
    path: '/api/mfa/recovery-code/regenerate',
    handler: 'regenerate-recovery-code',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'DELETE',
    path: '/api/mfa/passkeys/{methodId}',
    handler: 'delete-passkey',
    category: 'authenticated',
    requires: 'self',
  },

  // ── Usage and activity ───────────────────────────────────────────
  // Bytes stored and bytes served are storage telemetry, not payment data, and
  // the console fetches them on every page — gating them on `billing.view`
  // would leave a Member or ReadOnly staring at a blank console. Money lives
  // under /api/billing and keeps `billing.view`.
  {
    method: 'GET',
    path: '/api/usage',
    handler: 'get-usage',
    category: 'authenticated',
    requires: 'buckets.read',
  },
  {
    method: 'GET',
    path: '/api/usage/trends',
    handler: 'get-usage-trends',
    category: 'authenticated',
    requires: 'buckets.read',
  },
  // The dashboard's preview of the audit log: the org's recent bucket and key
  // events, plus buckets created outside the console. Gated like the audit page
  // it links to.
  {
    method: 'GET',
    path: '/api/activity',
    handler: 'get-activity',
    category: 'authenticated',
    requires: 'audit.view',
  },

  // ── Audit log ────────────────────────────────────────────────────
  // The org's recorded history, written in the same transaction as the mutation
  // it describes. Two routes rather than one taking `format=csv`, so the
  // manifest states each gate declaratively: this permission depends on which
  // endpoint was called, not on the request body, which is what the
  // `in-handler` escape hatch is for. Keeping them apart also keeps the row cap
  // and the `audit.exported` write on the route that has them.
  //
  // Both queries scope to the org resolved from the caller's membership, never
  // from a request parameter.
  {
    method: 'GET',
    path: '/api/audit',
    handler: 'list-audit-events',
    category: 'authenticated',
    requires: 'audit.view',
  },
  {
    method: 'GET',
    path: '/api/audit/export',
    handler: 'export-audit-events',
    category: 'authenticated',
    requires: 'audit.export',
  },

  // ── Billing ──────────────────────────────────────────────────────
  {
    method: 'GET',
    path: '/api/billing',
    handler: 'get-billing',
    category: 'authenticated',
    requires: 'billing.view',
  },
  {
    method: 'GET',
    path: '/api/billing/invoices',
    handler: 'list-invoices',
    category: 'authenticated',
    requires: 'billing.view',
  },
  {
    method: 'POST',
    path: '/api/billing/setup-intent',
    handler: 'create-setup-intent',
    category: 'authenticated',
    requires: 'billing.manage',
  },
  {
    method: 'POST',
    path: '/api/billing/activate',
    handler: 'activate-subscription',
    category: 'authenticated',
    requires: 'billing.manage',
  },
  {
    method: 'POST',
    path: '/api/billing/promotion-code',
    handler: 'check-promotion-code',
    category: 'authenticated',
    requires: 'billing.manage',
  },
  {
    method: 'POST',
    path: '/api/billing/portal',
    handler: 'create-portal-session',
    category: 'authenticated',
    requires: 'billing.manage',
  },

  // ── Website forms ────────────────────────────────────────────────
  // Posted by filone.com visitors, who have no console session. filone.com
  // proxies /api/forms/* here, so the browser sees its own origin and the API's
  // CORS stays locked to the console. Turnstile, checked in the handler, is
  // what stands between the route and a bot.
  {
    method: 'POST',
    path: '/api/forms/encryption-beta-waitlist',
    handler: 'join-encryption-beta-waitlist',
    category: 'public',
  },

  // ── Webhooks ─────────────────────────────────────────────────────
  { method: 'POST', path: '/api/stripe/webhook', handler: 'stripe-webhook', category: 'webhook' },
  // Marketing unsubscribes and resubscribes made in SendGrid, recorded in Attio.
  {
    method: 'POST',
    path: '/api/sendgrid/webhook',
    handler: 'sendgrid-webhook',
    category: 'webhook',
  },
] as const satisfies readonly RouteManifestEntry[];

/**
 * The handler names the manifest actually declares. Infrastructure keyed by
 * handler (`ROUTE_INFRA_CONFIGS` in sst.config.ts) types its keys against this
 * union, so a key naming no route is a compile error instead of a route that
 * silently deploys without its IAM grants and environment.
 */
export type RouteHandler = (typeof MANIFEST)[number]['handler'];

/**
 * The manifest as an ordinary array of entries. Widened on purpose: consumers
 * read optional fields (`requires`, `cookieRequires`, `ragAllowlisted`) off
 * arbitrary elements, which the union of exact literal types does not permit.
 * The handler name is the one literal worth keeping, so it survives the
 * widening and anything keyed by handler can be checked against it.
 */
export const ROUTE_MANIFEST: readonly (RouteManifestEntry & { handler: RouteHandler })[] = MANIFEST;
