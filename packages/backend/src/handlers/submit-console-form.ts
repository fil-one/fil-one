import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { errorResponse } from '../lib/console-form.ts';
import { CONSOLE_FORMS, isConsoleFormName } from '../lib/console-forms.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/** POST /api/me/forms/{form}: any of the console's forms (lib/console-forms.ts lists them). */
export async function baseHandler(
  event: AuthenticatedEvent,
): Promise<APIGatewayProxyStructuredResultV2> {
  const formName = event.pathParameters?.form;
  if (!isConsoleFormName(formName)) return errorResponse(404, 'Unknown form.');
  return CONSOLE_FORMS[formName](event.body, getUserInfo(event));
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
