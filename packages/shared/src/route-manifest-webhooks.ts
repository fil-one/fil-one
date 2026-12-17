import type { RouteManifestEntry } from './route-manifest.ts';

/**
 * The webhook routes of {@link ROUTE_MANIFEST}, kept apart only because the
 * manifest is at the file-length cap. Spread into it in place, so their order
 * there is this order.
 */
export const WEBHOOK_ROUTES = [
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
