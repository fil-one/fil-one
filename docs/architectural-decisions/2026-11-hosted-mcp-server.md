# ADR: Hosted MCP server in the console backend

**Status:** Proposed
**Date:** 2026-11-18

## Context

filoneMCP is a separate TypeScript codebase with two entry points. Both expose the same 35 `fil_one_*` tools for storage, analytics, content insight and key audit.

|                     | Local mode                                                              | Hosted mode                                                                        |
| ------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Runs on             | The user's machine; the agent starts it over stdio                      | A container Fil One would run behind the console's domain                          |
| User signs in with  | A Fil One access key in environment variables, limited to named buckets | Auth0 login, then an MCP OAuth token from filoneMCP's own OAuth server             |
| Storage credentials | The user's key, held in process memory                                  | S3 keys the user pastes in the console, encrypted with `VAULT_KEY` and stored      |
| State               | In memory                                                               | PostgreSQL: grants, sessions, tokens, rate limits, an enrollment ledger, audit log |
| Status              | Usable, published as a private npm package                              | Release candidate; never deployed                                                  |

Large transfers already go directly between the client and Fil One through presigned URLs. Inline reads, verification and content insight pass object bytes through the server, capped at 1 to 16 MiB per call.

The hosted container would be a second production system that duplicates what the console backend already runs:

- **A second stack to operate.** A container service, ALB and CloudFront routing, RDS PostgreSQL with `verify-full` TLS, startup migrations, a managed `VAULT_KEY` and exact trusted-proxy CIDRs. None of it exists in fil-one.
- **Paid while idle.** The container and database run all the time; the console backend is Lambda and DynamoDB, billed per request.
- **It stores customer secrets.** Anyone holding the database and `VAULT_KEY` gets direct access to customer data.
- **It can't do account work.** It has no API for access keys, usage is stubbed, and costs are list-price estimates.
- **Duplicated identity and limits.** Its own OAuth server, sessions and rate limiting sit beside the console's Auth0 handling.

## Decisions

### 1. Hosted MCP is a route in the console backend

Add `POST /api/mcp` on the existing API Gateway, handled by a Lambda built with the project's `createFunction` helper. The handler is stateless [JSON-RPC](https://www.jsonrpc.org/specification) over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports): one JSON response per JSON-RPC request, `202` with no body for a notification, no sessions and no server-sent events. A `GET /api/mcp` route answers 405, and a request whose `MCP-Protocol-Version` the server doesn't support gets 400. Under `2025-03-26`, the version a request with no header is taken to use, a JSON-RPC batch of up to 20 messages gets one response per request in it, answered one at a time so a batch costs no more at once than a single call; a larger batch gets 400. Later versions dropped batches. A request whose `Origin` is not one of the console's gets 403, the protection against DNS rebinding that Streamable HTTP requires; agents outside a browser send no `Origin`. State lives in the console's existing DynamoDB tables; there is no PostgreSQL. The first tool, `list_buckets`, runs the console's bucket list route. The MCP routes answer 404 until `MCP_ENABLED` is on, which PR previews leave off. In production, until launch, `MCP_FOUNDATION_ONLY` refuses every signed-in account outside the Foundation with 403, so the tools can be tested against the GA regions, and the console shows no way to connect an agent.

### 2. Auth0 is the authorization server

[MCP clients](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) find Auth0 through the [protected-resource metadata](https://www.rfc-editor.org/rfc/rfc9728) at `/.well-known/oauth-protected-resource/api/mcp`, and sign the user in with the console's own connections. Auth0 issues access tokens whose audience is the MCP URL ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)). Clients register through [Client ID Metadata Documents](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/); [dynamic client registration](https://www.rfc-editor.org/rfc/rfc7591) stays off. The backend verifies the token and resolves the same user, org and role as a console session.

Stack setup configures each Auth0 tenant behind the MCP URL: Client ID Metadata Document support with dynamic registration of those clients, the resource-parameter compatibility profile (MCP clients name the API with `resource`, not Auth0's `audience`), and a default grant that lets third-party clients ask for user tokens for the MCP API. Without these, clients can't register or get a token; `auth.fil.one` doesn't advertise CIMD today. The setup's Management API client needs `read:resource_servers`, `create:resource_servers`, `update:tenant_settings`, `read:client_grants` and `create:client_grants`.

### 3. Tools act as the user, with the console's permissions

An MCP token carries the user's identity, not scopes of its own. Each tool runs the console route that does the same job, as the caller: the permission the route manifest names, the subscription guard at the route's access level, then the route's own handler, given an event built from the MCP request. That event carries what the MCP route's own middleware set, such as the request deadline, so a handler that reads it works as it does in the console. The tool refuses, answers and audits exactly as that route does, so the MCP can never do more than the user can in the console. A tool with no matching route, such as listing objects, which the console does through a presigned URL, runs the checks of the route closest to it. The route itself requires no single permission, because one permission such as `buckets.read` would fit only read tools. A route with a gate of its own beyond those checks, such as the content-insight allowlist, gets a tool only once that tool applies the gate too; none does today.

The client names the org with the console's `X-Org-Id` header; a request without it acts in the user's default org. The token is not bound to an org. On every request the backend reads the caller's membership and role in the named org, refuses an org they are not in with 403, and runs each route's permission check for that role. An org restricted to its own identity provider refuses MCP tokens with 403, since the token doesn't say which connection signed the user in.

### 4. Fil One never reads object contents

Every read and write of object data goes through a [presigned URL](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html) that the agent fetches itself. Tools return metadata and links, never object bytes.

### 5. Presigned URLs are signed with the org's console key

The backend checks the user's role and the bucket policy, then signs with the org's console key, as the console's presign handler does. Fil One keeps only the console key's secret, in SSM, and no secret of a key a user creates, so it can't sign as a user's key. Lifetimes stay short, because an issued URL stays valid until it expires.

### 6. No tool creates or rotates an access key

Creating or rotating a key returns its secret, so a tool that did either would hand an agent a credential that outlives its MCP token and works without it, outside every check the MCP runs. The agent gets object data through presigned URLs instead (decision 4). `list_access_keys` stays, because it returns no secrets. Deleting a key is left out with them, so creating, rotating and deleting keys stays in the console.

### 7. No MCP-specific quotas or concurrency limits

The route has the same limits as other console routes.

### 8. Local mode stays a separate implementation

filoneMCP's stdio package keeps working with the user's own scoped key. Sharing code with the hosted route can wait.

## Consequences

The database, the OAuth server and the stored customer keys go away; the remaining work is mostly adding tools.

| Concern                  | filoneMCP hosted mode                                                        | This decision                                                                         |
| ------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Sign-in and tokens       | Own OAuth server; sessions and tokens in PostgreSQL                          | Auth0 tokens for the MCP URL                                                          |
| Identity and permissions | Connection grants with their own scopes                                      | The console's user, org membership and role                                           |
| Storage credentials      | Pasted S3 keys, stored encrypted                                             | None stored per user; the org's console key signs after role and bucket-policy checks |
| State                    | PostgreSQL                                                                   | The console's existing DynamoDB tables                                                |
| Quotas and limits        | 50 connections per owner, per-owner request budgets, per-process concurrency | None beyond what console routes have                                                  |
| Transport                | Long-running HTTP server                                                     | Stateless JSON-RPC, one JSON response per request; 202 for a notification             |

### Accepted costs

- **The backend check is the only control on object access.** A presigned URL carries the console key's full access, so storage doesn't apply the user's limits when the URL is used, and revoking access doesn't cancel URLs already issued.
- **No hosted equivalent of inline reads, verification or content insight.** The agent downloads the object and does that work itself.
- **A 30-second ceiling per request.** [API Gateway HTTP APIs cap an integration at 30 s](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html), and raising the Lambda timeout doesn't change that. A batch shares that ceiling across its messages, so a batch of slow calls can time out as a whole where the same calls sent one per request would not.
- **Clients without Client ID Metadata Document support need a pasted client id.** Cursor and Gemini CLI connect through one pre-registered public Auth0 client.
- **Two implementations.** Local and hosted tools can drift apart until they share code.
- **One consent covers every org.** A token can act in any org the user belongs to, with their role there. Leaving an org or a role change applies on the next request. A client that can't send custom headers acts only in the default org.

### Follow-up work

- Add the tools users need first, written against backend services: members and roles, usage and billing, bucket creation.
- Add a docs.filone.com page before turning off `MCP_FOUNDATION_ONLY` in production; until then the PRs carry the `docs:gated` label.

## Alternatives considered

### Deploy filoneMCP's hosted container as built

Rejected for the reasons in Context: a second stack to run, paid while idle, stored customer keys, and no account tools.

### Port filoneMCP's hosted mode to Lambda with its own OAuth and grant store

Replacing PostgreSQL with DynamoDB would remove the container, but keep a second OAuth server and the pasted customer keys. Auth0 and the console's permissions already cover both.

### Act as an access key the agent names

Fil One stores no secret of a key a user creates, so the backend can't sign as that key. Storing every new key's secret would make the console hold all of them. A Hilt route that presigns as a key would cover only Forge, not FTH or Aurora.

### Auth0 Organizations for picking the org

The [organizations ADR](2026-08-organizations-roles-m1.md) keeps orgs in DynamoDB. With [Auth0 Organizations](https://auth0.com/docs/manage-users/organizations), the picker always offers a personal account, the B2C plan caps them at 10, and every membership would be copied into Auth0.

### Bind the token to one org chosen at sign-in

A [post-login Auth0 Action](https://auth0.com/docs/customize/actions/explore-triggers/signup-and-login-triggers/login-trigger/redirect-with-actions) would send the user to a Fil One org picker and put the chosen org on the access token as a claim. It limits one consent to one org, but needs a redirect step and a secret shared between the Action and the backend, has to carry the org across token refresh, and makes switching org mean authorizing the agent again.

### Turn on dynamic client registration

It opens an endpoint that creates applications in the tenant, creates a new client on every fresh connection, and the 2025-11-25 MCP spec makes it optional in favour of Client ID Metadata Documents.

## Open questions

- **Request duration.** Which tools could need more than 30 s? A longer tool needs a [Lambda Function URL](https://docs.aws.amazon.com/lambda/latest/dg/urls-configuration.html) behind the Router, or an async job.
- **Client support.** Claude (web and Desktop), Codex CLI and VS Code support Client ID Metadata Documents. Claude Code and ChatGPT need an end-to-end test: Claude Code uses a random loopback port, and ChatGPT defaults to `private_key_jwt`, which Auth0 limits to Enterprise. Auth0's dynamic registration of these clients is Early Access. Without `scopes_supported` in the resource metadata, some clients may not ask for a refresh token.

## References

- [MCP specification: authorization (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
- [MCP specification: transports (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [RFC 9728: OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728)
- [RFC 8707: Resource Indicators for OAuth 2.0](https://www.rfc-editor.org/rfc/rfc8707)
- [RFC 7591: OAuth 2.0 Dynamic Client Registration](https://www.rfc-editor.org/rfc/rfc7591)
- [OAuth Client ID Metadata Document (IETF draft)](https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/)
- [Auth0: Client ID Metadata Documents](https://auth0.com/docs/get-started/auth0-overview/create-applications/cimd-overview)
- [Auth0: redirect with Actions](https://auth0.com/docs/customize/actions/explore-triggers/signup-and-login-triggers/login-trigger/redirect-with-actions)
- [ADR: Organizations and roles, M1](2026-08-organizations-roles-m1.md)
