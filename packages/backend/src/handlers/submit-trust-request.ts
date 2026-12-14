import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { TrustRequestRequestSchema } from '@filone/shared';
import { sendTrustRequestEmail } from '../lib/form-follow-up-emails.ts';
import { TRUST_DOCUMENT_TITLES } from '../lib/form-options.ts';
import { answer, handleWebsiteForm } from '../lib/website-form.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

export const TRUST_REQUEST_ATTIO_LIST = 'trust_request';
export const TRUST_REQUEST_TURNSTILE_ACTION = 'trust-request';

/** The filone.com trust center document request (DPA, BAA). */
export function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handleWebsiteForm(event, {
    logName: 'trust-request',
    schema: TrustRequestRequestSchema,
    turnstileAction: TRUST_REQUEST_TURNSTILE_ACTION,
    toRecord: (s) => {
      const documents = s.documents.map((d) => TRUST_DOCUMENT_TITLES[d]);
      return {
        list: TRUST_REQUEST_ATTIO_LIST,
        entryValues: { documents_requested: documents, note: s.note },
        noteTitle: 'Trust center document request',
        noteLines: [
          ...answer('Company', s.company),
          ...answer('Documents requested', documents),
          ...answer('Note', s.note),
        ],
      };
    },
    sendFollowUp: (s) => sendTrustRequestEmail({ to: s.email, firstName: s.firstName }),
  });
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
