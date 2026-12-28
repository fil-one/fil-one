import { AUDIT_EVENT_TYPES, type UsageTrendsPeriod } from '@filone/shared';
import { baseHandler as getActivity } from '../../handlers/get-activity.ts';
import { baseHandler as getUsage } from '../../handlers/get-usage.ts';
import { baseHandler as getUsageTrends } from '../../handlers/get-usage-trends.ts';
import { baseHandler as listAuditEvents } from '../../handlers/list-audit-events.ts';
import { AccessLevel } from '../../middleware/subscription-guard.ts';
import { toQuery, type ConsoleTool } from './mcp-console-tools.ts';

const USAGE_TRENDS_PERIODS = ['24h', '7d', '30d'] as const satisfies UsageTrendsPeriod[];

const AUDIT_INSTANT = {
  type: 'string',
  description: 'An ISO-8601 instant with milliseconds and Z, such as 2026-11-01T00:00:00.000Z.',
} as const;

/** Tools that read the organization's usage, activity and audit log. */
export const USAGE_TOOLS: ConsoleTool[] = [
  {
    definition: {
      name: 'get_usage',
      title: 'Get usage',
      description:
        "Your organization's storage and egress used, in bytes, how many buckets and objects " +
        'it has, and how many of its access keys your role lets you see.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    toRouteCall: () => ({
      handler: 'get-usage',
      baseHandler: getUsage,
      accessLevel: AccessLevel.Read,
    }),
  },
  {
    definition: {
      name: 'get_usage_trends',
      title: 'Get usage trends',
      description:
        "Your organization's storage and egress over time: hourly for 24h, daily for 7d or 30d.",
      inputSchema: {
        type: 'object',
        properties: {
          period: {
            type: 'string',
            enum: USAGE_TRENDS_PERIODS,
            description: 'The window to show; 7d when left out.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'get-usage-trends',
      baseHandler: getUsageTrends,
      accessLevel: AccessLevel.Read,
      queryStringParameters: toQuery(args),
    }),
  },
  {
    definition: {
      name: 'get_activity',
      title: 'Get recent activity',
      description:
        'The latest bucket and access key changes in your organization, newest first: buckets ' +
        'created or deleted, and access keys created, rotated or deleted. For Owner and Admin. ' +
        'Object changes are not included, nor is a bucket deleted with the S3 API.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'At most this many entries; 10 when left out.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'get-activity',
      baseHandler: getActivity,
      accessLevel: AccessLevel.Read,
      queryStringParameters: toQuery(args),
    }),
  },
  {
    definition: {
      name: 'list_audit_events',
      title: 'List audit events',
      description:
        "One page of your organization's audit log, newest first. Pass nextCursor back as " +
        'cursor, with the same filters, for the next page.',
      inputSchema: {
        type: 'object',
        properties: {
          from: {
            ...AUDIT_INSTANT,
            description: `Only events at or after this. ${AUDIT_INSTANT.description}`,
          },
          to: {
            ...AUDIT_INSTANT,
            description: `Only events before this; now when left out. ${AUDIT_INSTANT.description}`,
          },
          eventType: {
            type: 'string',
            enum: AUDIT_EVENT_TYPES,
            description: 'Only events of this type.',
          },
          actorId: { type: 'string', description: 'Only events by this member, by their userId.' },
          cursor: { type: 'string', description: 'nextCursor from the page before.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'list-audit-events',
      baseHandler: listAuditEvents,
      accessLevel: AccessLevel.Read,
      queryStringParameters: toQuery(args),
    }),
  },
];
