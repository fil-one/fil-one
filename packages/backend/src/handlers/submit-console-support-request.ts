import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ConsoleSupportRequestSchema } from '@filone/shared';
import {
  answer,
  errorResponse,
  getMemberOrgId,
  getSessionName,
  parseConsoleForm,
  recordConsoleForm,
} from '../lib/console-form.ts';
import { SUPPORT_CATEGORY_TITLES } from '../lib/form-options.ts';
import { resolveOrgName } from '../lib/org-profile.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

/** The Attio list filone.com's Support form also writes to. */
export const SUPPORT_ATTIO_LIST = 'support';

/**
 * A support request from the console. It names the active organization only
 * when the person is a member of it. The address is the login's; the body
 * carries one only when the login has none.
 */
export async function baseHandler(
  event: AuthenticatedEvent,
): Promise<APIGatewayProxyStructuredResultV2> {
  const parsed = parseConsoleForm(event.body, ConsoleSupportRequestSchema);
  if (!parsed.ok) return parsed.response;
  const form = parsed.data;
  const user = getUserInfo(event);

  const email = user.email ?? form.email;
  if (!email) return errorResponse(400, 'Enter an email address.');
  const name = getSessionName(user);
  const orgId = getMemberOrgId(user);
  const orgName = orgId ? await resolveOrgName(orgId) : '';
  const categories = form.categories.map((c) => SUPPORT_CATEGORY_TITLES[c]);

  return recordConsoleForm({
    log: 'console-support-request',
    email,
    name,
    list: SUPPORT_ATTIO_LIST,
    entryValues: {
      categories,
      description: form.message,
      source: 'Console',
      language: 'English',
      organization_name: orgName || undefined,
      organization_id: orgId,
    },
    noteTitle: 'Support request (console)',
    // What the session vouches for first, the typed description last, so the
    // description cannot pass as an organization line
    noteLines: [
      ...answer('Fil One organization', orgName),
      ...answer('Fil One organization ID', orgId),
      ...answer('Categories', categories),
      ...answer('Description', form.message),
    ],
  });
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
