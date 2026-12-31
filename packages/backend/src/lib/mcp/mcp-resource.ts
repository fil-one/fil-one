import type { MiddlewareObj, Request } from '@middy/core';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { isFoundationEmail, type ErrorResponse } from '@filone/shared';
import { ResponseBuilder } from '../response-builder.ts';
import { getVerifiedEmail, type AuthenticatedEvent } from '../user-context.ts';

/**
 * The MCP endpoint's URL. It is also the audience of the access tokens the
 * endpoint accepts: MCP clients ask Auth0 for a token for this resource (RFC 8707).
 */
export function getMcpResourceUrl(): string {
  return process.env.MCP_RESOURCE_URL!;
}

/** RFC 9728: the well-known prefix at the resource's origin, followed by its path. */
export function getMcpResourceMetadataUrl(): string {
  const { origin, pathname } = new URL(getMcpResourceUrl());
  return `${origin}/.well-known/oauth-protected-resource${pathname}`;
}

/** The MCP routes stay dark until launch. Read per call so tests can flip it. */
export function isMcpEnabled(): boolean {
  return process.env.MCP_ENABLED === 'true';
}

/** Answers 404 ahead of everything else, sign-in included, while MCP is off. */
export function mcpEnabledMiddleware(): MiddlewareObj<
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
  Error,
  Context
> {
  const before = (): APIGatewayProxyStructuredResultV2 | void =>
    isMcpEnabled() ? undefined : new ResponseBuilder().status(404).emptyBody().build();
  return { before };
}

/** Before launch, production serves MCP to the Foundation's own accounts only. Read per call so tests can flip it. */
function isMcpFoundationOnly(): boolean {
  return process.env.MCP_FOUNDATION_ONLY === 'true';
}

/**
 * Refuses a signed-in caller outside the Foundation while MCP is limited to
 * it, so the tools can be tested against production before launch. Runs after
 * the auth middleware, which resolves the caller.
 */
export function mcpFoundationOnlyMiddleware() {
  // shortcut: one email domain is the whole allowlist; add per-email rows, as
  // RAG access has, if someone outside the Foundation must test before launch.
  const before = (
    request: Request<APIGatewayProxyEventV2, APIGatewayProxyResultV2, Error, Context>,
  ): APIGatewayProxyStructuredResultV2 | undefined => {
    if (!isMcpFoundationOnly()) return undefined;
    // Verified only: an unverified address proves nothing about who holds it.
    if (isFoundationEmail(getVerifiedEmail(request.event as AuthenticatedEvent))) return undefined;
    return new ResponseBuilder()
      .status(403)
      .body<ErrorResponse>({ message: 'MCP is not available for this account yet.' })
      .build();
  };
  return { before } satisfies MiddlewareObj<
    APIGatewayProxyEventV2,
    APIGatewayProxyResultV2,
    Error,
    Context
  >;
}
