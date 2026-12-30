import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('sst', () => ({
  Resource: {
    HubSpotServiceKey: { value: 'test-service-key' },
  },
}));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import {
  HUBSPOT_MARKETING_SUBSCRIPTION_TYPE_ID,
  HUBSPOT_WEBHOOK_RETRY,
  getContactSubscriptionStatus,
  getMarketingSubscriptionStatus,
  listContactEmails,
  upsertContactSubscriptionStatus,
} from './hubspot-client.ts';
import { HubSpotLifecycleStatus } from './hubspot-lifecycle-status.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const STATUSES_BASE = 'https://api.hubapi.com/communication-preferences/2026-03/statuses/';

function fail(status: number, body = 'boom') {
  return new Response(body, { status });
}

// ---------------------------------------------------------------------------
// getMarketingSubscriptionStatus
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('getMarketingSubscriptionStatus', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns the marketing subscription status and when it changed', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        results: [
          { subscriptionId: 9999, status: 'SUBSCRIBED', timestamp: '2026-01-01T00:00:00Z' },
          {
            subscriptionId: HUBSPOT_MARKETING_SUBSCRIPTION_TYPE_ID,
            status: 'UNSUBSCRIBED',
            timestamp: '2026-02-01T00:00:00Z',
          },
        ],
      }),
    );

    await expect(getMarketingSubscriptionStatus('user+tag@example.com')).resolves.toStrictEqual({
      status: 'UNSUBSCRIBED',
      timestamp: '2026-02-01T00:00:00Z',
    });
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      `${STATUSES_BASE}user%2Btag%40example.com?channel=EMAIL`,
    );
  });

  it('returns undefined when only other subscription types have a status', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ results: [{ subscriptionId: 9999, status: 'SUBSCRIBED' }] }),
    );

    await expect(getMarketingSubscriptionStatus('any@example.com')).resolves.toBeUndefined();
  });

  it('returns undefined when HubSpot has no such contact', async () => {
    mockFetch.mockResolvedValueOnce(fail(404));

    await expect(getMarketingSubscriptionStatus('any@example.com')).resolves.toBeUndefined();
  });

  it('limits how long each attempt may take, so a stalled request ends and is retried', async () => {
    const signals: unknown[] = [];
    mockFetch
      .mockImplementationOnce((_url, init) => {
        signals.push(init?.signal);
        return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
      })
      .mockImplementationOnce((_url, init) => {
        signals.push(init?.signal);
        return Promise.resolve(jsonResponse({ results: [] }));
      });

    await getMarketingSubscriptionStatus('any@example.com');

    expect(signals).toStrictEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
    // One limit shared by both attempts would have run out before the retry began
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('retries a response whose body stalls past the time limit', async () => {
    // Headers arrived in time; the body then hit the limit while being read
    const stalledBody = new ReadableStream({
      start(controller) {
        controller.error(new DOMException('The operation timed out.', 'TimeoutError'));
      },
    });
    mockFetch
      .mockResolvedValueOnce(new Response(stalledBody, { status: 200 }))
      .mockResolvedValueOnce(
        jsonResponse({
          results: [
            {
              subscriptionId: HUBSPOT_MARKETING_SUBSCRIPTION_TYPE_ID,
              status: 'SUBSCRIBED',
              timestamp: '2026-01-01T00:00:00Z',
            },
          ],
        }),
      );

    expect(await getMarketingSubscriptionStatus('any@example.com')).toStrictEqual({
      status: 'SUBSCRIBED',
      timestamp: '2026-01-01T00:00:00Z',
    });
  });

  it("throws HubSpot's status and message when HubSpot refuses the read", async () => {
    mockFetch.mockResolvedValueOnce(fail(403, 'scope missing'));

    await expect(getMarketingSubscriptionStatus('any@example.com')).rejects.toMatchObject({
      name: 'HubSpotApiError',
      status: 403,
      responseBody: 'scope missing',
    });
  });
});

// ---------------------------------------------------------------------------
// listContactEmails
// ---------------------------------------------------------------------------

describe('listContactEmails', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('yields each page of addresses, following the paging cursor, and skips contacts without one', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({
          results: [
            { properties: { email: 'first@example.com' } },
            { properties: { email: null } },
          ],
          paging: { next: { after: 'any-cursor' } },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ results: [{ properties: { email: 'last@example.com' } }] }),
      );

    const pages: string[][] = [];
    for await (const page of listContactEmails()) pages.push(page);

    expect(pages).toStrictEqual([['first@example.com'], ['last@example.com']]);
    expect(mockFetch.mock.calls.map(([url]) => url)).toStrictEqual([
      'https://api.hubapi.com/crm/v3/objects/contacts?limit=100&properties=email',
      'https://api.hubapi.com/crm/v3/objects/contacts?limit=100&properties=email&after=any-cursor',
    ]);
  });

  it('throws on a 404 rather than yielding an empty page', async () => {
    mockFetch.mockResolvedValue(new Response('any body', { status: 404 }));

    await expect(listContactEmails().next()).rejects.toMatchObject({
      name: 'HubSpotApiError',
      status: 404,
    });
  });
});

// ---------------------------------------------------------------------------
// upsertContactSubscriptionStatus
// ---------------------------------------------------------------------------

const CONTACTS_BASE = 'https://api.hubapi.com/crm/v3/objects/contacts';

function jsonOk(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('upsertContactSubscriptionStatus', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('addresses the contact by filone_user_id, never by email', async () => {
    mockFetch.mockResolvedValueOnce(jsonOk({}));

    const outcome = await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Paying,
      email: 'someone@example.com',
    });

    expect(outcome).toBe('updated');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`${CONTACTS_BASE}/user-123?idProperty=filone_user_id`);
    expect(init?.method).toBe('PATCH');
    // The email was available, yet the steady-state write does not carry it.
    expect(init?.body as string).not.toContain('someone@example.com');

    const body = JSON.parse(init?.body as string);
    expect(body.properties.filone_subscription_status).toBe('paying');
    expect(body.properties.filone_subscription_status_updated).toEqual(expect.any(String));
  });

  it('url-encodes the user id', async () => {
    mockFetch.mockResolvedValueOnce(jsonOk({}));

    await upsertContactSubscriptionStatus({
      userId: 'auth0|abc/def',
      status: HubSpotLifecycleStatus.Trialing,
    });

    expect(mockFetch.mock.calls[0][0]).toBe(
      `${CONTACTS_BASE}/auth0%7Cabc%2Fdef?idProperty=filone_user_id`,
    );
  });

  it('bootstraps by email when no contact carries the id yet', async () => {
    mockFetch
      .mockResolvedValueOnce(fail(404))
      .mockResolvedValueOnce(jsonOk({ results: [{ id: '501' }] }));

    const outcome = await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Lapsed,
      email: 'someone@example.com',
    });

    expect(outcome).toBe('bootstrapped');

    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe(`${CONTACTS_BASE}/batch/upsert`);
    const body = JSON.parse(init?.body as string);
    expect(body.inputs[0].idProperty).toBe('email');
    expect(body.inputs[0].id).toBe('someone@example.com');
    // The id is stamped in the same call, so the next write skips this path.
    expect(body.inputs[0].properties.filone_user_id).toBe('user-123');
    expect(body.inputs[0].properties.filone_subscription_status).toBe('lapsed');
  });

  it('reports unmatched when the id is unknown and no email is available', async () => {
    mockFetch.mockResolvedValueOnce(fail(404));

    const outcome = await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Paying,
    });

    expect(outcome).toBe('unmatched');
    // No bootstrap attempt without an email to match on.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports unmatched when the email matches no contact', async () => {
    mockFetch.mockResolvedValueOnce(fail(404)).mockResolvedValueOnce(jsonOk({ results: [] }));

    const outcome = await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Paying,
      email: 'stale@example.com',
    });

    expect(outcome).toBe('unmatched');
  });

  it('retries a 429 and succeeds', async () => {
    mockFetch.mockResolvedValueOnce(fail(429, 'rate limited')).mockResolvedValueOnce(jsonOk({}));

    const outcome = await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Paying,
    });

    expect(outcome).toBe('updated');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("honours the caller's retry budget", async () => {
    // The webhook budget is one retry, not the default three — 1s/2s/4s of backoff
    // does not fit the route's 10s timeout. A fresh Response per attempt: the body
    // can only be read once.
    mockFetch.mockImplementation(() => Promise.resolve(fail(503, 'unavailable')));

    await expect(
      upsertContactSubscriptionStatus({
        userId: 'user-123',
        status: HubSpotLifecycleStatus.Paying,
        retry: HUBSPOT_WEBHOOK_RETRY,
      }),
    ).rejects.toThrow(/contact status update failed \(503\)/);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 400 — a missing property will never succeed', async () => {
    mockFetch.mockResolvedValue(fail(400, 'Property "filone_user_id" does not exist'));

    await expect(
      upsertContactSubscriptionStatus({
        userId: 'user-123',
        status: HubSpotLifecycleStatus.Paying,
      }),
    ).rejects.toThrow(/contact status update failed \(400\)/);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sends the bearer token', async () => {
    mockFetch.mockResolvedValueOnce(jsonOk({}));

    await upsertContactSubscriptionStatus({
      userId: 'user-123',
      status: HubSpotLifecycleStatus.Paying,
    });

    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      headers: expect.objectContaining({ Authorization: 'Bearer test-service-key' }),
    });
  });
});

// ---------------------------------------------------------------------------
// getContactSubscriptionStatus
// ---------------------------------------------------------------------------

describe('getContactSubscriptionStatus', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns the stored status', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonOk({ id: '501', properties: { filone_subscription_status: 'paying' } }),
    );

    await expect(getContactSubscriptionStatus('user-123')).resolves.toBe('paying');
    expect(mockFetch.mock.calls[0][0]).toBe(
      `${CONTACTS_BASE}/user-123?idProperty=filone_user_id&properties=filone_subscription_status`,
    );
  });

  it('returns null when no contact carries the id', async () => {
    mockFetch.mockResolvedValueOnce(fail(404));
    await expect(getContactSubscriptionStatus('user-123')).resolves.toBeNull();
  });

  it('returns null when the contact exists but the property is unset', async () => {
    mockFetch.mockResolvedValueOnce(jsonOk({ id: '501', properties: {} }));
    await expect(getContactSubscriptionStatus('user-123')).resolves.toBeNull();
  });
});
