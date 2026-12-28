import { PutBucketPolicyRequestSchema } from '@filone/shared';
import { baseHandler as deleteBucketPolicy } from '../../handlers/delete-bucket-policy.ts';
import { baseHandler as getBucketAnalytics } from '../../handlers/get-bucket-analytics.ts';
import { baseHandler as getBucketPolicy } from '../../handlers/get-bucket-policy.ts';
import { baseHandler as putBucketPolicy } from '../../handlers/put-bucket-policy.ts';
import { AccessLevel } from '../../middleware/subscription-guard.ts';
import { isRecord } from './json-rpc.ts';
import { BUCKET_IN_REGION, toBucketAddress, type ConsoleTool } from './mcp-console-tools.ts';

/** Tools that read a bucket's numbers and read or change who may use it. */
export const BUCKET_POLICY_TOOLS: ConsoleTool[] = [
  {
    definition: {
      name: 'get_bucket_policy',
      title: 'Get bucket policy',
      description:
        "Read a bucket's policy: which members may do what in it. Returns the policy and the " +
        'etag to pass to put_bucket_policy.',
      inputSchema: BUCKET_IN_REGION,
      annotations: { readOnlyHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'get-bucket-policy',
      baseHandler: getBucketPolicy,
      accessLevel: AccessLevel.Read,
      ...toBucketAddress(args),
    }),
    toResult: (body, _args, headers) => ({ ...(isRecord(body) && body), etag: headers?.ETag }),
  },
  {
    definition: {
      name: 'put_bucket_policy',
      title: 'Put bucket policy',
      description:
        "Replace a bucket's policy, which changes who can read, write and delete its objects. " +
        'Pass the etag from get_bucket_policy, so a change made since is not overwritten.',
      inputSchema: {
        type: 'object',
        properties: {
          ...BUCKET_IN_REGION.properties,
          policy: {
            type: 'object',
            description:
              'The whole policy document, in the shape get_bucket_policy returns it: ' +
              'Version 2012-10-17 and a Statement list. A statement names members as ' +
              '{"AWS": ["arn:aws:iam:::user/<userId>"]}.',
          },
          etag: {
            type: 'string',
            description:
              'The etag get_bucket_policy returned. Without it, the policy is replaced whatever it is now.',
          },
        },
        required: ['bucketName', 'region', 'policy'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    // The route answers with the schema's message alone, which does not say where a document is wrong.
    findProblem: (args) => {
      const parsed = PutBucketPolicyRequestSchema.safeParse({ policy: args.policy });
      if (parsed.success) return undefined;
      const [issue] = parsed.error.issues;
      return `${issue.path.join('.')}: ${issue.message}`;
    },
    toRouteCall: (args) => ({
      handler: 'put-bucket-policy',
      baseHandler: putBucketPolicy,
      accessLevel: AccessLevel.Write,
      ...toBucketAddress(args),
      ...(typeof args.etag === 'string' && { headers: { 'if-match': args.etag } }),
      body: { policy: args.policy },
    }),
    toResult: (_body, _args, headers) => ({ etag: headers?.ETag }),
  },
  {
    definition: {
      name: 'delete_bucket_policy',
      title: 'Delete bucket policy',
      description:
        "Delete a bucket's policy, which removes every member's access to it that the policy granted.",
      inputSchema: {
        ...BUCKET_IN_REGION,
        properties: {
          ...BUCKET_IN_REGION.properties,
          etag: {
            type: 'string',
            description:
              'The etag get_bucket_policy returned. Without it, the policy is deleted whatever it is now.',
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'delete-bucket-policy',
      baseHandler: deleteBucketPolicy,
      accessLevel: AccessLevel.Write,
      ...toBucketAddress(args),
      ...(typeof args.etag === 'string' && { headers: { 'if-match': args.etag } }),
    }),
    toResult: (_body, args) => ({ bucketName: args.bucketName, policy: null }),
  },
  {
    definition: {
      name: 'get_bucket_analytics',
      title: 'Get bucket analytics',
      description: 'How many objects a bucket holds and how many bytes they use.',
      inputSchema: BUCKET_IN_REGION,
      annotations: { readOnlyHint: true },
    },
    toRouteCall: (args) => ({
      handler: 'get-bucket-analytics',
      baseHandler: getBucketAnalytics,
      accessLevel: AccessLevel.Read,
      ...toBucketAddress(args),
    }),
  },
];
