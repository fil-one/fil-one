import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ConsoleContactSalesRequestSchema } from '@filone/shared';
import { parseConsoleForm, recordConsoleForm } from '../lib/console-form.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { answer } from '../lib/website-form.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';
import { CONTACT_SALES_ATTIO_LIST } from './submit-contact-sales.ts';

/**
 * Contact sales from the console's billing page. It goes on the same Attio list
 * as the website form, marked as from the console, and sends no follow-up.
 */
export async function baseHandler(
  event: AuthenticatedEvent,
): Promise<APIGatewayProxyStructuredResultV2> {
  const parsed = parseConsoleForm(event.body, ConsoleContactSalesRequestSchema);
  if (!parsed.ok) return parsed.response;
  const form = parsed.data;
  const { orgId } = getUserInfo(event);

  return recordConsoleForm({
    log: 'console-contact-sales',
    email: form.email,
    name: form.name,
    list: CONTACT_SALES_ATTIO_LIST,
    entryValues: { message: form.message, source: 'Console', language: 'English' },
    noteTitle: 'Contact sales (console)',
    noteLines: [
      ...answer('Company', form.company),
      ...answer('How can we help', form.message),
      ...answer('Fil One organization ID', orgId),
    ],
  });
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
