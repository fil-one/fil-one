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
 * Turn the signed-in user's marketing email on or off. SendGrid is changed
 * first, because it decides what is sent; a SendGrid failure fails the request
 * so the toggle does not show a choice that did not take. Attio then records
 * the choice. Its failure is logged rather than returned: the choice is in
 * effect, and the record can be repaired from the log.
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
  if (marketingEmailsOptedIn) {
    await subscribeToMarketing({ email });
  } else {
    await unsubscribeFromMarketing([email]);
  }

  try {
    await recordMarketingConsent({ email, optedIn: marketingEmailsOptedIn, at: new Date() });
  } catch (err) {
    console.error('[update-preferences] Attio consent record failed', {
      optedIn: marketingEmailsOptedIn,
      error: err,
    });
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
