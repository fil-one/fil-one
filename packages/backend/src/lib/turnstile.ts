import { Stage } from '@filone/shared';

/**
 * Checks a Cloudflare Turnstile token, the proof a website form was filled in
 * by a person and not a script. The widget on the page issues the token; only
 * this server-side check makes it mean anything, since a bot can post any
 * string it likes.
 *
 * See https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 */

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** A hung check must not hold the form open. */
const VERIFY_TIMEOUT_MS = 5_000;

export type TurnstileResult =
  | { valid: true }
  /** Cloudflare answered and refused the token, or it was issued for another form. */
  | { valid: false; reason: 'rejected'; errorCodes: string[] }
  /** Cloudflare never answered: a network error, the timeout, or a 5xx. */
  | { valid: false; reason: 'unavailable' };

interface SiteverifyResponse {
  success: boolean;
  action?: string;
  'error-codes'?: string[];
  /** Set when the secret is one of Cloudflare's published testing keys. */
  metadata?: { result_with_testing_key?: boolean };
}

/**
 * Verify `token`, and that the widget that issued it carried `expectedAction`.
 * The action ties a token to one form: without the check, a token solved on
 * any page using our site key would pass here too.
 *
 * Never throws, so the caller decides what a failed check answers.
 */
export async function verifyTurnstileToken(
  token: string,
  expectedAction: string,
): Promise<TurnstileResult> {
  // Imported here rather than at module scope, as in mailer.ts: a test that
  // never reaches the check need not supply the secret.
  const { Resource } = await import('sst');

  let result: SiteverifyResponse;
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      body: new URLSearchParams({
        secret: Resource.TurnstileSecretKey.value,
        response: token,
      }),
    });
    if (!response.ok) {
      console.error('[turnstile] Siteverify answered with an error', { status: response.status });
      return { valid: false, reason: 'unavailable' };
    }
    result = (await response.json()) as SiteverifyResponse;
  } catch (err) {
    // A timeout arrives here as an AbortError, and a body that is not JSON as a
    // SyntaxError. Neither says anything about the token.
    console.error('[turnstile] Siteverify request failed', { error: err });
    return { valid: false, reason: 'unavailable' };
  }

  if (!result.success) {
    return { valid: false, reason: 'rejected', errorCodes: result['error-codes'] ?? [] };
  }
  // Cloudflare's testing keys pass every token and report no action. Stages
  // other than production use one (sst.config.ts), so local and preview forms
  // work without a real widget. Production must never run on one.
  if (result.metadata?.result_with_testing_key) {
    if (process.env.FILONE_STAGE === Stage.Production) {
      console.error('[turnstile] Production is configured with a testing secret');
      return { valid: false, reason: 'rejected', errorCodes: ['testing-key-in-production'] };
    }
    return { valid: true };
  }
  if (result.action !== expectedAction) {
    return { valid: false, reason: 'rejected', errorCodes: ['action-mismatch'] };
  }
  return { valid: true };
}
