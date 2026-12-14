import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ConsoleSupportRequestSchema } from '@filone/shared';
import { errorResponse, parseConsoleForm, recordConsoleForm } from '../lib/console-form.ts';
import { SUPPORT_CATEGORY_TITLES } from '../lib/form-options.ts';
import { resolveOrgName } from '../lib/org-profile.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { getUserInfo } from '../lib/user-context.ts';
import { answer } from '../lib/website-form.ts';
import { authMiddleware } from '../middleware/auth.ts';
import { csrfMiddleware } from '../middleware/csrf.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';
import { SUPPORT_ATTIO_LIST } from './submit-support-request.ts';

/**
 * A support request from the console. The organization comes from the session,
 * so unlike the HubSpot form it is the one the person is signed in to. The
 * address is the login's; the body carries one only when the login has none.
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
  // A password account that never set a name has its address as one.
  const name = user.name && !user.name.includes('@') ? user.name : '';
  const orgName = await resolveOrgName(user.orgId);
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
      organization_id: user.orgId,
    },
    noteTitle: 'Support request (console)',
    noteLines: [
      ...answer('Categories', categories),
      ...answer('Description', form.message),
      ...answer('Fil One organization', orgName),
      ...answer('Fil One organization ID', user.orgId),
    ],
  });
}

export const handler = middy(baseHandler)
  .use(httpHeaderNormalizer())
  .use(authMiddleware())
  .use(csrfMiddleware())
  .use(errorHandlerMiddleware());
