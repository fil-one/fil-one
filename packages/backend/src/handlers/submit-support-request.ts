import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { SupportRequestSchema } from '@filone/shared';
import { FORM_LANGUAGE_TITLES, SUPPORT_CATEGORY_TITLES } from '../lib/form-options.ts';
import { answer, handleWebsiteForm } from '../lib/website-form.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

export const SUPPORT_ATTIO_LIST = 'support';
export const SUPPORT_TURNSTILE_ACTION = 'support';

/**
 * The filone.com Support form, English and Spanish. It writes the request to
 * Attio; opening a help desk ticket and its acknowledgement email come with
 * the help desk (sc-1274).
 */
export function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handleWebsiteForm(event, {
    logName: 'support-request',
    schema: SupportRequestSchema,
    turnstileAction: SUPPORT_TURNSTILE_ACTION,
    toRecord: (s) => {
      const categories = s.categories.map((c) => SUPPORT_CATEGORY_TITLES[c]);
      return {
        list: SUPPORT_ATTIO_LIST,
        entryValues: {
          categories,
          description: s.description,
          source: 'Website',
          language: FORM_LANGUAGE_TITLES[s.language],
        },
        noteTitle: 'Support request (website)',
        noteLines: [
          ...answer('Company', s.company),
          ...answer('Categories', categories),
          ...answer('Description', s.description),
        ],
      };
    },
  });
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
