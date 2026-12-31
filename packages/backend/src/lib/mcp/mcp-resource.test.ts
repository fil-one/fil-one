import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from '@middy/core';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda';

vi.mock('sst', () => ({ Resource: {} }));

import { mcpFoundationOnlyMiddleware } from './mcp-resource.ts';
import { buildEvent } from '../../test/lambda-test-utilities.ts';

function runGate(email: string, emailVerified = true) {
  const event = buildEvent({
    userInfo: { userId: 'any-user', orgId: 'any-org', email, emailVerified },
    method: 'POST',
  });
  const request = { event } as unknown as Request<
    APIGatewayProxyEventV2,
    APIGatewayProxyResultV2,
    Error,
    Context
  >;
  return mcpFoundationOnlyMiddleware().before(request);
}

const REFUSAL = {
  statusCode: 403,
  body: JSON.stringify({ message: 'MCP is not available for this account yet.' }),
};

describe('mcpFoundationOnlyMiddleware', () => {
  afterEach(() => {
    delete process.env.MCP_FOUNDATION_ONLY;
  });

  it('lets any account through while MCP is not limited to the Foundation', () => {
    expect(runGate('any-user@example.com')).toBeUndefined();
  });

  it('lets a Foundation account through while MCP is limited to the Foundation', () => {
    process.env.MCP_FOUNDATION_ONLY = 'true';

    expect(runGate('any-user@fil.org')).toBeUndefined();
  });

  it.each([
    ['an account outside the Foundation', 'any-user@example.com', true],
    // The address is the Foundation's, but nobody has proved they own it.
    ['a Foundation address that is not verified', 'any-user@fil.org', false],
  ])(
    'refuses %s with 403 while MCP is limited to the Foundation',
    (_case, email, emailVerified) => {
      process.env.MCP_FOUNDATION_ONLY = 'true';

      expect(runGate(email, emailVerified)).toMatchObject(REFUSAL);
    },
  );
});
