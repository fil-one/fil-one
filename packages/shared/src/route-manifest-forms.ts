import type { RouteManifestEntry } from './route-manifest.ts';

/**
 * The form routes of {@link ROUTE_MANIFEST}, kept apart only because the
 * manifest is at the file-length cap. Spread into it in place, so their order
 * there is this order.
 */
export const FORM_ROUTES = [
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
  {
    method: 'POST',
    path: '/api/forms/contact-sales',
    handler: 'submit-contact-sales',
    category: 'public',
  },
  {
    method: 'POST',
    path: '/api/forms/partner-apply',
    handler: 'submit-partner-application',
    category: 'public',
  },
  {
    method: 'POST',
    path: '/api/forms/host-apply',
    handler: 'submit-host-application',
    category: 'public',
  },
  {
    method: 'POST',
    path: '/api/forms/trust-request',
    handler: 'submit-trust-request',
    category: 'public',
  },
  {
    method: 'POST',
    path: '/api/forms/support',
    handler: 'submit-support-request',
    category: 'public',
  },

  // ── Console forms ────────────────────────────────────────────────
  // Sent by signed-in customers, so a session stands in for Turnstile. 'self'
  // so anyone signed in can write in, a read-only member or one whose
  // membership is what went wrong included. They change no org state; the
  // support request only reads the session's org to name it for the team.
  {
    method: 'POST',
    path: '/api/me/contact-sales',
    handler: 'submit-console-contact-sales',
    category: 'authenticated',
    requires: 'self',
  },
  {
    method: 'POST',
    path: '/api/me/support-request',
    handler: 'submit-console-support-request',
    category: 'authenticated',
    requires: 'self',
  },
] as const satisfies readonly RouteManifestEntry[];
