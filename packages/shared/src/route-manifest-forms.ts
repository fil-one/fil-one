import type { RouteManifestEntry } from './route-manifest.ts';

/**
 * The console forms' route in {@link ROUTE_MANIFEST}, kept apart only because the
 * manifest is at the file-length cap. Spread into it in place.
 */
export const FORM_ROUTES = [
  // ── Console forms ────────────────────────────────────────────────
  // Sent by signed-in customers, so a session stands in for a spam check.
  // 'self' so anyone signed in can write in, a read-only member or one whose
  // membership is what went wrong included. They change no org state, and they
  // name the session's org to the team only when the sender is a member of it.
  // `form` is one of CONSOLE_FORM_NAMES (api/forms.ts).
  {
    method: 'POST',
    path: '/api/me/forms/{form}',
    handler: 'submit-console-form',
    category: 'authenticated',
    requires: 'self',
  },
] as const satisfies readonly RouteManifestEntry[];
