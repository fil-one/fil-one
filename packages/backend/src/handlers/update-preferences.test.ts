import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { OrgRole } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockSubscribeToMarketing = vi.fn();
const mockUnsubscribeFromMarketing = vi.fn();
vi.mock('../lib/sendgrid-marketing.ts', () => ({
  subscribeToMarketing: (...args: unknown[]) => mockSubscribeToMarketing(...args),
  unsubscribeFromMarketing: (...args: unknown[]) => mockUnsubscribeFromMarketing(...args),
}));

const mockRecordMarketingConsent = vi.fn();
vi.mock('../lib/marketing-consent.ts', () => ({
  recordMarketingConsent: (...args: unknown[]) => mockRecordMarketingConsent(...args),
}));

vi.mock('sst', () => sstResourceMock());

vi.mock('../lib/auth-secrets.ts', () => ({
  getAuthSecrets: () => ({
    AUTH0_CLIENT_ID: 'test-client-id',
    AUTH0_CLIENT_SECRET: 'test-client-secret',
  }),
}));

const mockJwtVerify = vi.fn();
vi.mock('jose', () => ({
  jwtVerify: (token: unknown, jwks: unknown, opts: unknown) => mockJwtVerify(token, jwks, opts),
  decodeJwt: vi.fn(),
  createRemoteJWKSet: vi.fn((_url: unknown) => 'mock-jwks'),
}));

const ddbMock = mockClient(DynamoDBClient);

process.env.AUTH0_DOMAIN = 'test.auth0.com';
process.env.AUTH0_AUDIENCE = 'https://api.test.com';

import { handler } from './update-preferences.ts';
import { buildEvent, buildContext, stubMembershipRead } from '../test/lambda-test-utilities.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MOCK_SUB = 'auth0|abc123';
const MOCK_ORG_ID = 'org-1';
const MOCK_USER_ID = 'user-1';
const MOCK_EMAIL = 'user@example.com';
const MOCK_CSRF_TOKEN = 'csrf-token-value';

function preferencesEvent(body: unknown) {
  const event = buildEvent({
    cookies: [
      `hs_access_token=valid-token`,
      `hs_id_token=id-token`,
      `hs_csrf_token=${MOCK_CSRF_TOKEN}`,
    ],
    userInfo: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, email: MOCK_EMAIL },
    body: JSON.stringify(body),
    method: 'PATCH',
    rawPath: '/api/me/preferences',
  });
  event.headers['x-csrf-token'] = MOCK_CSRF_TOKEN;
  return event;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PATCH /api/me/preferences handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ddbMock.reset();
    stubMembershipRead(ddbMock, {
      orgId: MOCK_ORG_ID,
      userId: MOCK_USER_ID,
      role: OrgRole.Owner,
    });
    mockSubscribeToMarketing.mockResolvedValue({ added: true });
    mockUnsubscribeFromMarketing.mockResolvedValue(undefined);
    mockRecordMarketingConsent.mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    mockJwtVerify.mockResolvedValue({
      payload: { sub: MOCK_SUB, email: MOCK_EMAIL, email_verified: true },
    });

    // Auth middleware: resolve existing user
    ddbMock
      .on(GetItemCommand, {
        TableName: 'UserInfoTable',
        Key: { pk: { S: `SUB#${MOCK_SUB}` }, sk: { S: 'IDENTITY' } },
      })
      .resolves({
        Item: {
          pk: { S: `SUB#${MOCK_SUB}` },
          sk: { S: 'IDENTITY' },
          userId: { S: MOCK_USER_ID },
          orgId: { S: MOCK_ORG_ID },
        },
      });

    // Auth middleware: org confirmed
    ddbMock
      .on(GetItemCommand, {
        TableName: 'UserInfoTable',
        Key: { pk: { S: `ORG#${MOCK_ORG_ID}` }, sk: { S: 'PROFILE' } },
      })
      .resolves({
        Item: {
          orgConfirmed: { BOOL: true },
          setupStatus: { S: 'AURORA_S3_ACCESS_KEY_CREATED' },
        },
      });
  });

  it('suppresses the address in SendGrid and records the opt-out in Attio', async () => {
    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: false }),
      buildContext(),
    );

    expect(result).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ marketingEmailsOptedIn: false }),
    });
    expect(mockUnsubscribeFromMarketing).toHaveBeenCalledWith([MOCK_EMAIL]);
    expect(mockSubscribeToMarketing).not.toHaveBeenCalled();
    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: MOCK_EMAIL,
      optedIn: false,
      at: expect.any(Date),
    });
  });

  it('records the opt-in in Attio before subscribing the address in SendGrid', async () => {
    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: true }),
      buildContext(),
    );

    expect(result).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ marketingEmailsOptedIn: true }),
    });
    expect(mockSubscribeToMarketing).toHaveBeenCalledWith({ email: MOCK_EMAIL });
    expect(mockUnsubscribeFromMarketing).not.toHaveBeenCalled();
    expect(mockRecordMarketingConsent).toHaveBeenCalledWith({
      email: MOCK_EMAIL,
      optedIn: true,
      at: expect.any(Date),
    });
    expect(mockRecordMarketingConsent.mock.invocationCallOrder[0]).toBeLessThan(
      mockSubscribeToMarketing.mock.invocationCallOrder[0],
    );
  });

  it('returns the opt-in when the list add is skipped, as it is before the list exists', async () => {
    mockSubscribeToMarketing.mockResolvedValue({
      added: false,
      reason: 'stage_has_no_marketing_list',
    });

    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: true }),
      buildContext(),
    );

    expect(result).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ marketingEmailsOptedIn: true }),
    });
  });

  it('logs the user and the reason when the list add fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockSubscribeToMarketing.mockResolvedValue({ added: false, reason: 'request_failed' });

    await handler(preferencesEvent({ marketingEmailsOptedIn: true }), buildContext());

    expect(log).toHaveBeenCalledWith('[update-preferences] Opted in without a marketing list add', {
      userId: MOCK_USER_ID,
      reason: 'request_failed',
    });
  });

  it('returns 500 and changes nothing in SendGrid when Attio cannot record an opt-in', async () => {
    mockRecordMarketingConsent.mockRejectedValue(new Error('any Attio failure'));

    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: true }),
      buildContext(),
    );

    expect(result).toMatchObject({ statusCode: 500 });
    expect(mockSubscribeToMarketing).not.toHaveBeenCalled();
  });

  it('returns 500 when SendGrid cannot clear the suppression for an opt-in', async () => {
    mockSubscribeToMarketing.mockRejectedValue(new Error('any SendGrid failure'));

    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: true }),
      buildContext(),
    );

    expect(result).toMatchObject({ statusCode: 500 });
  });

  it('returns 500 and records nothing when SendGrid refuses an opt-out', async () => {
    mockUnsubscribeFromMarketing.mockRejectedValue(new Error('any SendGrid failure'));

    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: false }),
      buildContext(),
    );

    expect(result).toMatchObject({ statusCode: 500 });
    expect(mockRecordMarketingConsent).not.toHaveBeenCalled();
  });

  it('returns the opt-out and logs the user when only the Attio record fails', async () => {
    const failure = new Error('any Attio failure');
    mockRecordMarketingConsent.mockRejectedValue(failure);
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: false }),
      buildContext(),
    );

    expect(result).toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ marketingEmailsOptedIn: false }),
    });
    expect(logError).toHaveBeenCalledWith('[update-preferences] Attio opt-out record failed', {
      userId: MOCK_USER_ID,
      error: failure,
    });
  });

  it('returns 400 when the authenticated user has no email', async () => {
    // Auth middleware derives email from the JWT; omit it from the payload here.
    mockJwtVerify.mockResolvedValue({
      payload: { sub: MOCK_SUB, email_verified: true },
    });

    const event = buildEvent({
      cookies: [
        `hs_access_token=valid-token`,
        `hs_id_token=id-token`,
        `hs_csrf_token=${MOCK_CSRF_TOKEN}`,
      ],
      userInfo: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID },
      body: JSON.stringify({ marketingEmailsOptedIn: true }),
      method: 'PATCH',
      rawPath: '/api/me/preferences',
    });
    event.headers['x-csrf-token'] = MOCK_CSRF_TOKEN;

    const result = await handler(event, buildContext());

    expect(result).toMatchObject({ statusCode: 400 });
    expect(mockSubscribeToMarketing).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid JSON body', async () => {
    const event = buildEvent({
      cookies: [
        `hs_access_token=valid-token`,
        `hs_id_token=id-token`,
        `hs_csrf_token=${MOCK_CSRF_TOKEN}`,
      ],
      userInfo: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, email: MOCK_EMAIL },
      body: 'not-json{',
      method: 'PATCH',
      rawPath: '/api/me/preferences',
    });
    event.headers['x-csrf-token'] = MOCK_CSRF_TOKEN;

    const result = await handler(event, buildContext());

    expect(result).toMatchObject({ statusCode: 400 });
  });

  it('returns 400 when marketingEmailsOptedIn is not a boolean', async () => {
    const result = await handler(
      preferencesEvent({ marketingEmailsOptedIn: 'yes' }),
      buildContext(),
    );

    expect(result).toMatchObject({ statusCode: 400 });
  });

  it('returns 400 when body is empty', async () => {
    const result = await handler(preferencesEvent({}), buildContext());

    expect(result).toMatchObject({ statusCode: 400 });
  });

  it('returns 403 when CSRF token is missing', async () => {
    const event = buildEvent({
      cookies: [
        `hs_access_token=valid-token`,
        `hs_id_token=id-token`,
        `hs_csrf_token=${MOCK_CSRF_TOKEN}`,
      ],
      userInfo: { userId: MOCK_USER_ID, orgId: MOCK_ORG_ID, email: MOCK_EMAIL },
      body: JSON.stringify({ marketingEmailsOptedIn: false }),
      method: 'PATCH',
      rawPath: '/api/me/preferences',
    });
    // Intentionally not setting x-csrf-token header

    const result = await handler(event, buildContext());

    expect(result).toMatchObject({ statusCode: 403 });
  });
});
