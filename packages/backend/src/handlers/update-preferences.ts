import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyResultV2 } from 'aws-lambda';
import type { PreferencesResponse, ErrorResponse } from '@filone/shared';
import { UpdatePreferencesSchema } from '@filone/shared';
import { ResponseBuilder } from '../lib/response-builder.ts';
import { recordMarketingConsent } from '../lib/marketing-consent.ts';
import { subscribeToMarketing, unsubscribeFromMarketing } from '../lib/sendgrid-marketing.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/**
 * Turn the signed-in user's marketing email on or off. Each step is ordered so
 * that a failure part-way leaves the toggle reading off (get-preferences.ts
 * reads the group suppression and Attio) and nobody receiving marketing email
 * with the toggle off.
 *
 * - On: Attio records the opt-in first, since it is what the toggle reads;
 *   then SendGrid clears the group suppression. A failure of either fails the
 *   request. The list add that follows is best-effort: until the list exists
 *   it adds nobody, and Attio keeps the opt-in to add them from later.
 * - Off: SendGrid suppresses the address first, since that stops the sends
 *   and turns the toggle off; its failure fails the request. Attio's record of
 *   the opt-out is then logged on failure rather than returned.
 */
async function baseHandler(event: AuthenticatedEvent): Promise<APIGatewayProxyResultV2> {
  const { email } = getUserInfo(event);

  let body: unknown;
  try {
    body = JSON.parse(event.body ?? '{}');
  } catch {
    return new ResponseBuilder()
      .status(400)
      .body<ErrorResponse>({ message: 'Invalid JSON body' })
      .build();
  }

  const parsed = UpdatePreferencesSchema.safeParse(body);
  if (!parsed.success) {
    return new ResponseBuilder()
      .status(400)
      .body<ErrorResponse>({ message: parsed.error.issues[0].message })
      .build();
  }

  if (!email) {
    return new ResponseBuilder()
      .status(400)
      .body<ErrorResponse>({ message: 'Email missing' })
      .build();
  }

  const { marketingEmailsOptedIn } = parsed.data;
  const at = new Date();
  if (marketingEmailsOptedIn) {
    await recordMarketingConsent({ email, optedIn: true, at });
    const listAdd = await subscribeToMarketing({ email });
    if (!listAdd.added) {
      console.log('[update-preferences] Opted in without a marketing list add', {
        reason: listAdd.reason,
      });
    }
  } else {
    await unsubscribeFromMarketing([email]);
    try {
      await recordMarketingConsent({ email, optedIn: false, at });
    } catch (err) {
      console.error('[update-preferences] Attio opt-out record failed', { error: err });
    }
  }

  return new ResponseBuilder()
    .status(200)
    .body<PreferencesResponse>({ marketingEmailsOptedIn })
    .build();
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
