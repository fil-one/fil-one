import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ConsoleContactSalesRequestSchema } from '@filone/shared';
import {
  answer,
  getMemberOrgId,
  getSessionName,
  parseConsoleForm,
  recordConsoleForm,
} from '../lib/console-form.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/** The Attio list filone.com's Contact sales form also writes to. */
export const CONTACT_SALES_ATTIO_LIST = 'contact_sales';

/**
 * Contact sales from the console's billing page. It goes on the same Attio list
 * as the website form, marked as from the console, and sends no follow-up.
 *
 * The person in Attio is the signed-in one: the address and name typed in the
 * dialog are only what sales should reply to, and go in the note, so a typed
 * address cannot write to someone else's record. A login without an address
 * has only the typed contact to go by, so it takes the typed name too.
 */
export async function baseHandler(
  event: AuthenticatedEvent,
): Promise<APIGatewayProxyStructuredResultV2> {
  const parsed = parseConsoleForm(event.body, ConsoleContactSalesRequestSchema);
  if (!parsed.ok) return parsed.response;
  const form = parsed.data;
  const user = getUserInfo(event);

  return recordConsoleForm({
    log: 'console-contact-sales',
    email: user.email ?? form.email,
    name: user.email ? getSessionName(user) : getSessionName(user) || form.name,
    list: CONTACT_SALES_ATTIO_LIST,
    entryValues: { message: form.message, source: 'Console', language: 'English' },
    noteTitle: 'Contact sales (console)',
    noteLines: [
      ...answer('Contact name', form.name),
      ...answer('Contact email', form.email),
      ...answer('Company', form.company),
      ...answer('How can we help', form.message),
      ...answer('Fil One organization ID', getMemberOrgId(user)),
    ],
  });
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
