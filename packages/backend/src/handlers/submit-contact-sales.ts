import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ContactSalesRequestSchema } from '@filone/shared';
import { FORM_LANGUAGE_TITLES } from '../lib/form-options.ts';
import { answer, handleWebsiteForm } from '../lib/website-form.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

export const CONTACT_SALES_ATTIO_LIST = 'contact_sales';
export const CONTACT_SALES_TURNSTILE_ACTION = 'contact-sales';

/**
 * The filone.com Contact sales form, English and Spanish. It sends no
 * follow-up email, as in HubSpot (decided in sc-1273).
 */
export function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handleWebsiteForm(event, {
    logName: 'contact-sales',
    schema: ContactSalesRequestSchema,
    turnstileAction: CONTACT_SALES_TURNSTILE_ACTION,
    toRecord: (s) => ({
      list: CONTACT_SALES_ATTIO_LIST,
      entryValues: {
        data_to_store: s.dataToStore,
        source: 'Website',
        language: FORM_LANGUAGE_TITLES[s.language],
      },
      noteTitle: 'Contact sales (website)',
      noteLines: [...answer('Company', s.company), ...answer('Data to store', s.dataToStore)],
    }),
  });
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
