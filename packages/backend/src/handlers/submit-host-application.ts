import middy from '@middy/core';
import httpHeaderNormalizer from '@middy/http-header-normalizer';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { HostApplyRequestSchema } from '@filone/shared';
import { sendHostApplyEmail } from '../lib/form-follow-up-emails.ts';
import { answer, handleWebsiteForm } from '../lib/website-form.ts';
import { errorHandlerMiddleware } from '../middleware/error-handler.ts';

export const HOST_APPLY_ATTIO_LIST = 'host_apply';
export const HOST_APPLY_TURNSTILE_ACTION = 'host-apply';

/** The filone.com neocloud (Host apply) form. */
export function baseHandler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  return handleWebsiteForm(event, {
    logName: 'host-apply',
    schema: HostApplyRequestSchema,
    turnstileAction: HOST_APPLY_TURNSTILE_ACTION,
    toRecord: (s) => ({
      list: HOST_APPLY_ATTIO_LIST,
      entryValues: {
        gpu_locations: s.gpuLocations,
        gpu_fleet_size: s.gpuFleetSize,
        start_timeline: s.startTimeline,
        about_platform: s.aboutPlatform,
      },
      noteTitle: 'Neocloud (Host apply) form',
      noteLines: [
        ...answer('Company', s.company),
        ...answer('Job title', s.jobTitle),
        ...answer('GPU locations', s.gpuLocations),
        ...answer('GPU fleet size', s.gpuFleetSize),
        ...answer('Start timeline', s.startTimeline),
        ...answer('About their platform', s.aboutPlatform),
      ],
    }),
    sendFollowUp: (s) => sendHostApplyEmail({ to: s.email, firstName: s.firstName }),
  });
}

export const handler = middy(baseHandler).use(httpHeaderNormalizer()).use(errorHandlerMiddleware());
