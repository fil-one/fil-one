import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { PartnerApplyRequestSchema } from '@filone/shared';
import { sendPartnerApplyEmail } from '../lib/form-follow-up-emails.ts';
import { PARTNER_TYPE_TITLES } from '../lib/form-options.ts';
import { answer, handleWebsiteForm } from '../lib/website-form.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

export const PARTNER_APPLY_ATTIO_LIST = 'partner_apply';
export const PARTNER_APPLY_TURNSTILE_ACTION = 'partner-apply';

/** The filone.com Partner Program application. */
export function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handleWebsiteForm(event, {
    logName: 'partner-apply',
    schema: PartnerApplyRequestSchema,
    turnstileAction: PARTNER_APPLY_TURNSTILE_ACTION,
    toRecord: (s) => ({
      list: PARTNER_APPLY_ATTIO_LIST,
      entryValues: {
        partner_type: PARTNER_TYPE_TITLES[s.partnerType],
        company_size: s.companySize,
        company_website: s.companyWebsite,
        about_business: s.about,
      },
      noteTitle: 'Partner Program application',
      noteLines: [
        ...answer('Company', s.company),
        ...answer('Job title', s.jobTitle),
        ...answer('Company website', s.companyWebsite),
        ...answer('Partner type', PARTNER_TYPE_TITLES[s.partnerType]),
        ...answer('Company size', s.companySize),
        ...answer('About their business', s.about),
      ],
    }),
    sendFollowUp: (s) => sendPartnerApplyEmail({ to: s.email, firstName: s.firstName }),
  });
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
