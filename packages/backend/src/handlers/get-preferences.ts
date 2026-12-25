import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyResultV2 } from 'aws-lambda';
import type { PreferencesResponse } from '@filone/shared';
import { ResponseBuilder } from '../lib/response-builder.ts';
import { isOptedInToMarketing } from '../lib/marketing-consent.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/**
 * Whether the signed-in user has marketing email turned on: not unsubscribed
 * in SendGrid, from the marketing group or from all email, and opted in more recently than opted out
 * in Attio (lib/marketing-consent.ts). Always false on a stage with neither.
 */
async function baseHandler(event: AuthenticatedEvent): Promise<APIGatewayProxyResultV2> {
  const { email } = getUserInfo(event);

  // Without an email there is no person to look up. Treat as opted out.
  if (!email) {
    return new ResponseBuilder()
      .status(200)
      .body<PreferencesResponse>({ marketingEmailsOptedIn: false })
      .build();
  }

  const marketingEmailsOptedIn = await isOptedInToMarketing(email);

  return new ResponseBuilder()
    .status(200)
    .body<PreferencesResponse>({ marketingEmailsOptedIn })
    .build();
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(errorHandlerMiddleware());
