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
 * that a failure part-way leaves nobody receiving marketing email with the
 * toggle off (get-preferences.ts reads the suppressions and Attio).
 *
 * - On: Attio records the opt-in first, since it is what the toggle reads;
 *   then SendGrid clears the group and global suppressions. A failure of either fails the
 *   request. When only the second fails, an address that was not suppressed
 *   reads on without being on the list. The list add that follows is
 *   best-effort: until the list exists it adds nobody. Attio keeps the opt-in
 *   in both cases, to add them from later.
 * - Off: SendGrid suppresses the address first, since that stops the sends
 *   and turns the toggle off; its failure fails the request. Attio's record of
 *   the opt-out is then logged on failure rather than returned.
 */
async function baseHandler(event: AuthenticatedEvent): Promise<APIGatewayProxyResultV2> {
  const { email, userId } = getUserInfo(event);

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
        userId,
        reason: listAdd.reason,
      });
    }
  } else {
    await unsubscribeFromMarketing([email]);
    try {
      await recordMarketingConsent({ email, optedIn: false, at });
    } catch (err) {
      console.error('[update-preferences] Attio opt-out record failed', { userId, error: err });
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
