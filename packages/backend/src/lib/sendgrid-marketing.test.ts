import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

// A shared object, so a test can swap the list ID for the placeholder.
const marketingListId = vi.hoisted(() => ({ value: 'any-list-id' }));

vi.mock('sst', () =>
  sstResourceMock({
    SendGridApiKey: { value: 'any-sendgrid-key' },
    SendGridMarketingListId: marketingListId,
    SendGridMarketingGroupId: { value: 'any-group' },
  }),
);

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import {
  addMarketingContact,
  getSuppressedInMarketingGroup,
  isMarketingListSet,
  MARKETING_LIST_ID_PLACEHOLDER,
  subscribeToMarketing,
  unsubscribeFromMarketing,
} from './sendgrid-marketing.ts';

const ORIGINAL_STAGE = process.env.FILONE_STAGE;
const PERSON = { email: 'any@example.com', name: 'Ada Lovelace' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.FILONE_STAGE = Stage.Production;
  marketingListId.value = 'any-list-id';
});

afterEach(() => {
  process.env.FILONE_STAGE = ORIGINAL_STAGE;
});

describe('isMarketingListSet', () => {
  it('is true once the list ID holds a list', async () => {
    await expect(isMarketingListSet()).resolves.toBe(true);
  });

  it('is false while the list ID holds the placeholder', async () => {
    marketingListId.value = MARKETING_LIST_ID_PLACEHOLDER;

    await expect(isMarketingListSet()).resolves.toBe(false);
  });
});

describe('addMarketingContact', () => {
  it('adds the person to the marketing list with their split name', async () => {
    mockFetch.mockResolvedValue(new Response('{"job_id":"any-job"}', { status: 202 }));

    await expect(addMarketingContact(PERSON)).resolves.toStrictEqual({ added: true });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.sendgrid.com/v3/marketing/contacts');
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { Authorization: 'Bearer any-sendgrid-key' },
    });
    expect(JSON.parse(init!.body as string)).toStrictEqual({
      list_ids: ['any-list-id'],
      contacts: [{ email: 'any@example.com', first_name: 'Ada', last_name: 'Lovelace' }],
    });
  });

  it('keeps the names SendGrid has when the caller has none', async () => {
    mockFetch.mockResolvedValue(new Response('{"job_id":"any-job"}', { status: 202 }));

    await addMarketingContact({ email: 'any@example.com' });

    expect(JSON.parse(mockFetch.mock.calls[0]![1]!.body as string)).toStrictEqual({
      list_ids: ['any-list-id'],
      contacts: [{ email: 'any@example.com' }],
    });
  });

  it.each(['any-dev-stage', 'any-pr-stage'])(
    'adds nobody on the %s stage, which has no marketing list',
    async (stage) => {
      process.env.FILONE_STAGE = stage;

      await expect(addMarketingContact(PERSON)).resolves.toStrictEqual({
        added: false,
        reason: 'stage_has_no_marketing_list',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each([Stage.Production, Stage.Staging])(
    'adds nobody on %s while the list ID is still the placeholder',
    async (stage) => {
      process.env.FILONE_STAGE = stage;
      marketingListId.value = MARKETING_LIST_ID_PLACEHOLDER;

      await expect(addMarketingContact(PERSON)).resolves.toStrictEqual({
        added: false,
        reason: 'stage_has_no_marketing_list',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('reports a refusal without throwing', async () => {
    mockFetch.mockResolvedValue(new Response('{"errors":[]}', { status: 403 }));

    await expect(addMarketingContact(PERSON)).resolves.toStrictEqual({
      added: false,
      reason: 'rejected',
      status: 403,
    });
  });

  it('reports a request that never got an answer without throwing', async () => {
    mockFetch.mockRejectedValue(new TypeError('any network error'));

    await expect(addMarketingContact(PERSON)).resolves.toStrictEqual({
      added: false,
      reason: 'request_failed',
    });
  });
});

/** Answer each SendGrid call by its method and path. */
function answerByRoute(routes: Record<string, Response | (() => Response)>): void {
  mockFetch.mockImplementation(async (url, init) => {
    const key = `${init?.method} ${url.replace('https://api.sendgrid.com', '')}`;
    const route = routes[key];
    if (!route) throw new Error(`unexpected SendGrid call: ${key}`);
    return typeof route === 'function' ? route() : route;
  });
}

describe('subscribeToMarketing', () => {
  it('clears the group suppression and then adds the contact to the list', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%2Btag%40example.com': () =>
        new Response(null, { status: 204 }),
      'PUT /v3/marketing/contacts': () => new Response('{"job_id":"any-job"}', { status: 202 }),
    });

    await expect(subscribeToMarketing({ email: 'any+tag@example.com' })).resolves.toStrictEqual({
      added: true,
    });

    expect(mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toStrictEqual([
      'DELETE https://api.sendgrid.com/v3/asm/groups/any-group/suppressions/any%2Btag%40example.com',
      'PUT https://api.sendgrid.com/v3/marketing/contacts',
    ]);
  });

  it('reports a refused list add without throwing, once the suppression is cleared', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%40example.com': () =>
        new Response(null, { status: 204 }),
      'PUT /v3/marketing/contacts': () => new Response('{"errors":[]}', { status: 403 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: false,
      reason: 'rejected',
      status: 403,
    });
  });

  it('clears the suppression and adds nobody while the list ID is the placeholder', async () => {
    marketingListId.value = MARKETING_LIST_ID_PLACEHOLDER;
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%40example.com': () =>
        new Response(null, { status: 204 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: false,
      reason: 'stage_has_no_marketing_list',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('adds nobody when clearing the suppression fails', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%40example.com': () =>
        new Response('{"errors":[]}', { status: 500 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).rejects.toMatchObject({
      operation: 'remove group suppression',
      status: 500,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('getSuppressedInMarketingGroup', () => {
  it('returns the addresses SendGrid finds suppressed in the marketing group', async () => {
    mockFetch.mockResolvedValue(Response.json(['out@example.com']));

    await expect(
      getSuppressedInMarketingGroup(['in@example.com', 'out@example.com']),
    ).resolves.toStrictEqual(['out@example.com']);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.sendgrid.com/v3/asm/groups/any-group/suppressions/search');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init!.body as string)).toStrictEqual({
      recipient_emails: ['in@example.com', 'out@example.com'],
    });
  });
});

describe('unsubscribeFromMarketing', () => {
  it('suppresses the addresses in the marketing group', async () => {
    mockFetch.mockResolvedValue(
      Response.json({ recipient_emails: ['any@example.com'] }, { status: 201 }),
    );

    await unsubscribeFromMarketing(['any@example.com']);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.sendgrid.com/v3/asm/groups/any-group/suppressions');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init!.body as string)).toStrictEqual({
      recipient_emails: ['any@example.com'],
    });
  });

  it('calls nothing on a stage with no marketing group', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await unsubscribeFromMarketing(['any@example.com']);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws SendGrid's status when it refuses the suppression", async () => {
    mockFetch.mockResolvedValue(new Response('{"errors":[]}', { status: 401 }));

    await expect(unsubscribeFromMarketing(['any@example.com'])).rejects.toMatchObject({
      name: 'SendGridRequestError',
      operation: 'add group suppressions',
      status: 401,
    });
  });
});
