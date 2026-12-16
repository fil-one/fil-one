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
  isSubscribedToMarketing,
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

const CONTACT_SEARCH = 'POST /v3/marketing/contacts/search/emails';
const SUPPRESSION_SEARCH = 'POST /v3/asm/groups/any-group/suppressions/search';

function contactOnLists(listIds: string[]): Response {
  return Response.json({ result: { 'any@example.com': { contact: { list_ids: listIds } } } });
}

describe('isSubscribedToMarketing', () => {
  it.each([
    {
      case: 'on the list and not suppressed',
      lists: ['any-list-id'],
      suppressed: [],
      expected: true,
    },
    {
      case: 'on the list but suppressed in the marketing group',
      lists: ['any-list-id'],
      suppressed: ['any@example.com'],
      expected: false,
    },
    { case: 'only on another list', lists: ['other-list'], suppressed: [], expected: false },
  ])('returns $expected for an address $case', async ({ lists, suppressed, expected }) => {
    answerByRoute({
      [CONTACT_SEARCH]: contactOnLists(lists),
      [SUPPRESSION_SEARCH]: Response.json(suppressed),
    });

    await expect(isSubscribedToMarketing('any@example.com')).resolves.toBe(expected);
  });

  it('returns false for an address SendGrid has no contact for', async () => {
    answerByRoute({
      [CONTACT_SEARCH]: new Response('{"errors":[]}', { status: 404 }),
      [SUPPRESSION_SEARCH]: Response.json([]),
    });

    await expect(isSubscribedToMarketing('any@example.com')).resolves.toBe(false);
  });

  it('returns false without calling SendGrid on a stage with no marketing list', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await expect(isSubscribedToMarketing('any@example.com')).resolves.toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws SendGrid's status when it refuses the read", async () => {
    answerByRoute({
      [CONTACT_SEARCH]: contactOnLists(['any-list-id']),
      [SUPPRESSION_SEARCH]: new Response('{"errors":[]}', { status: 403 }),
    });

    await expect(isSubscribedToMarketing('any@example.com')).rejects.toMatchObject({
      name: 'SendGridRequestError',
      operation: 'search group suppressions',
      status: 403,
    });
  });
});

describe('subscribeToMarketing', () => {
  it('clears the group suppression and then adds the contact to the list', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%2Btag%40example.com': () =>
        new Response(null, { status: 204 }),
      'PUT /v3/marketing/contacts': () => new Response('{"job_id":"any-job"}', { status: 202 }),
    });

    await subscribeToMarketing({ email: 'any+tag@example.com' });

    expect(mockFetch.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toStrictEqual([
      'DELETE https://api.sendgrid.com/v3/asm/groups/any-group/suppressions/any%2Btag%40example.com',
      'PUT https://api.sendgrid.com/v3/marketing/contacts',
    ]);
  });

  it('throws when SendGrid refuses to add the contact', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%40example.com': () =>
        new Response(null, { status: 204 }),
      'PUT /v3/marketing/contacts': () => new Response('{"errors":[]}', { status: 400 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).rejects.toMatchObject({
      name: 'SendGridRequestError',
      operation: 'add contact',
      status: 400,
    });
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
