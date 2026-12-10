import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  EncryptionBetaWaitlistRequestSchema,
  FORM_CONSENT_TEXT,
  MARKETING_OPT_IN_TEXT,
} from '@filone/shared';
import type {
  EncryptionBetaWaitlistResponse,
  EncryptionBetaWaitlistSubmission,
  ErrorResponse,
} from '@filone/shared';
import {
  addListEntry,
  addPersonNote,
  assertPerson,
  hasListEntry,
  isAttioEnabled,
} from '../lib/attio-client.ts';
import { sendEncryptionBetaWaitlistEmail } from '../lib/encryption-beta-waitlist-email.ts';
import { ResponseBuilder } from '../lib/response-builder.ts';
import { addMarketingContact } from '../lib/sendgrid-marketing.ts';
import { verifyTurnstileToken } from '../lib/turnstile.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/** The Attio list the waitlist fills, by its slug. Created by hand in Attio. */
export const WAITLIST_ATTIO_LIST = 'encryption_beta_waitlist';

/**
 * The action the waitlist page's Turnstile widget sets, so a token solved on
 * another of our forms is refused here.
 */
export const WAITLIST_TURNSTILE_ACTION = 'encryption-beta-waitlist';

/**
 * Adds a filone.com visitor to the client-side encryption beta waitlist: the
 * person and their entry on the waitlist go to Attio, and a first signup gets a
 * confirmation email. A visitor who ticks the communications box is also added
 * to the SendGrid Marketing list; nobody else is, so marketing email reaches
 * only people who opted in.
 *
 * No session: the caller is a website visitor. Turnstile and the honeypot are
 * checked before anything is written.
 *
 * Every accepted request gets the same answer, whether the address is new, was
 * already on the list, or filled the honeypot, so the route cannot be used to
 * find out who signed up. Only a first signup sends the email, so each address
 * receives it once however often the form is posted.
 */
export async function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(event.body ?? '');
  } catch {
    return errorResponse(400, 'Invalid JSON body.');
  }
  const parsed = EncryptionBetaWaitlistRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return new ResponseBuilder()
      .status(400)
      .body({ message: 'Invalid request body.', issues: parsed.error.issues })
      .build();
  }
  const submission = parsed.data;

  if (submission.website) {
    console.warn('[encryption-beta-waitlist] Honeypot filled, submission dropped');
    return joinedResponse();
  }

  const check = await verifyTurnstileToken(submission.turnstileToken, WAITLIST_TURNSTILE_ACTION);
  if (!check.valid) {
    if (check.reason === 'unavailable') {
      return errorResponse(503, "We couldn't check this form right now. Try again in a minute.");
    }
    console.warn('[encryption-beta-waitlist] Turnstile refused the token', {
      errorCodes: check.errorCodes,
    });
    return errorResponse(400, 'The spam check failed. Reload the page and try again.');
  }

  let isFirstSignup: boolean;
  try {
    isFirstSignup = await recordSignup(submission, new Date());
  } catch (err) {
    console.error('[encryption-beta-waitlist] Attio write failed', { error: err });
    return errorResponse(502, "We couldn't save your signup. Try again in a minute.");
  }

  // The signup is saved, so neither step below fails the request; each logs
  // its own failure. They run together to stay inside the route's timeout.
  // The opt-in is added on a repeat signup too: it may be new this time.
  await Promise.all([
    isFirstSignup
      ? sendEncryptionBetaWaitlistEmail({ to: submission.email, name: submission.name })
      : undefined,
    submission.marketingOptIn
      ? addMarketingContact({ email: submission.email, name: submission.name })
      : undefined,
  ]);
  return joinedResponse();
}

/**
 * Write the signup to Attio. Returns whether the person was new to the
 * waitlist; a repeat updates their details and adds nothing else.
 */
async function recordSignup(
  submission: EncryptionBetaWaitlistSubmission,
  now: Date,
): Promise<boolean> {
  if (!isAttioEnabled()) {
    console.log('[encryption-beta-waitlist] Stage writes no Attio records', {
      stage: process.env.FILONE_STAGE,
    });
    return true;
  }

  const { source } = submission;
  const personId = await assertPerson({
    email: submission.email,
    name: submission.name,
    attributes: {
      consentAt: now.toISOString(),
      // Only a tick is written: an unticked box on this form must not clear an
      // opt-in the person gave on another one.
      marketingOptInAt: submission.marketingOptIn ? now.toISOString() : undefined,
      landingPage: source.landingPage,
      referrer: source.referrer,
      utmSource: source.utmSource,
      utmMedium: source.utmMedium,
      utmCampaign: source.utmCampaign,
      utmTerm: source.utmTerm,
      utmContent: source.utmContent,
    },
  });

  if (await hasListEntry(WAITLIST_ATTIO_LIST, personId)) {
    return false;
  }
  await addListEntry(WAITLIST_ATTIO_LIST, personId);
  await addPersonNote(
    personId,
    'Joined the client-side encryption beta waitlist',
    [
      ...(submission.company ? [`Company: ${submission.company}`] : []),
      `Signed up from: ${source.landingPage}`,
      `Consent given ${now.toISOString()}: "${FORM_CONSENT_TEXT}"`,
      ...(submission.marketingOptIn
        ? [`Opted in ${now.toISOString()}: "${MARKETING_OPT_IN_TEXT}"`]
        : []),
    ].join('\n\n'),
  );
  return true;
}

function joinedResponse(): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder()
    .status(200)
    .body<EncryptionBetaWaitlistResponse>({ status: 'joined' })
    .build();
}

function errorResponse(status: number, message: string): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder().status(status).body<ErrorResponse>({ message }).build();
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
