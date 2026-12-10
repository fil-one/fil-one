import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyResultV2 } from 'aws-lambda';
import type { PreferencesResponse } from '@filone/shared';
import { ResponseBuilder } from '../lib/response-builder.ts';
import { isSubscribedToMarketing } from '../lib/sendgrid-marketing.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/**
 * Whether the signed-in user receives marketing email, as SendGrid decides it:
 * on the marketing list and not unsubscribed from the marketing group. Always
 * false on a stage with no marketing list.
 */
async function baseHandler(event: AuthenticatedEvent): Promise<APIGatewayProxyResultV2> {
  const { email } = getUserInfo(event);

  // Without an email there is no SendGrid contact to look up. Treat as opted out.
  if (!email) {
    return new ResponseBuilder()
      .status(200)
      .body<PreferencesResponse>({ marketingEmailsOptedIn: false })
      .build();
  }

  const marketingEmailsOptedIn = await isSubscribedToMarketing(email);

  return new ResponseBuilder()
    .status(200)
    .body<PreferencesResponse>({ marketingEmailsOptedIn })
    .build();
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(errorHandlerMiddleware());
