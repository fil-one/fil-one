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
  isMarketingListSet,
  isSuppressedForMarketing,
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

const CLEAR_GROUP = 'DELETE /v3/asm/groups/any-group/suppressions/any%40example.com';
const CLEAR_GLOBAL = 'DELETE /v3/asm/suppressions/global/any%40example.com';
const ADD_CONTACT = 'PUT /v3/marketing/contacts';

/** The calls made to SendGrid, as "METHOD /path". */
function getCalls(): string[] {
  return mockFetch.mock.calls.map(
    ([url, init]) => `${init?.method} ${url.replace('https://api.sendgrid.com', '')}`,
  );
}

describe('subscribeToMarketing', () => {
  const cleared = () => new Response(null, { status: 204 });
  const added = () => new Response('{"job_id":"any-job"}', { status: 202 });

  it('clears the group and global suppressions and then adds the contact to the list', async () => {
    answerByRoute({ [CLEAR_GROUP]: cleared, [CLEAR_GLOBAL]: cleared, [ADD_CONTACT]: added });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: true,
    });

    expect(getCalls()).toStrictEqual([CLEAR_GROUP, CLEAR_GLOBAL, ADD_CONTACT]);
  });

  it('encodes the address in both suppression paths', async () => {
    answerByRoute({
      'DELETE /v3/asm/groups/any-group/suppressions/any%2Btag%40example.com': cleared,
      'DELETE /v3/asm/suppressions/global/any%2Btag%40example.com': cleared,
      [ADD_CONTACT]: added,
    });

    await expect(subscribeToMarketing({ email: 'any+tag@example.com' })).resolves.toStrictEqual({
      added: true,
    });
  });

  it('adds the contact when SendGrid holds no global suppression to clear', async () => {
    answerByRoute({
      [CLEAR_GROUP]: cleared,
      [CLEAR_GLOBAL]: () => new Response('{"errors":[]}', { status: 404 }),
      [ADD_CONTACT]: added,
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: true,
    });
  });

  it('reports a refused list add without throwing, once the suppressions are cleared', async () => {
    answerByRoute({
      [CLEAR_GROUP]: cleared,
      [CLEAR_GLOBAL]: cleared,
      [ADD_CONTACT]: () => new Response('{"errors":[]}', { status: 403 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: false,
      reason: 'rejected',
      status: 403,
    });
  });

  it('clears the suppressions and adds nobody while the list ID is the placeholder', async () => {
    marketingListId.value = MARKETING_LIST_ID_PLACEHOLDER;
    answerByRoute({ [CLEAR_GROUP]: cleared, [CLEAR_GLOBAL]: cleared });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).resolves.toStrictEqual({
      added: false,
      reason: 'stage_has_no_marketing_list',
    });
    expect(getCalls()).toStrictEqual([CLEAR_GROUP, CLEAR_GLOBAL]);
  });

  it.each([
    { failing: CLEAR_GROUP, operation: 'remove group suppression' },
    { failing: CLEAR_GLOBAL, operation: 'remove global suppression' },
  ])('adds nobody when "$operation" fails', async ({ failing, operation }) => {
    answerByRoute({
      [CLEAR_GROUP]: cleared,
      [CLEAR_GLOBAL]: cleared,
      [failing]: () => new Response('{"errors":[]}', { status: 500 }),
    });

    await expect(subscribeToMarketing({ email: 'any@example.com' })).rejects.toMatchObject({
      operation,
      status: 500,
    });
    expect(getCalls()).toStrictEqual([CLEAR_GROUP, CLEAR_GLOBAL]);
  });
});

describe('isSuppressedForMarketing', () => {
  const SEARCH_GROUP = 'POST /v3/asm/groups/any-group/suppressions/search';
  const READ_GLOBAL = 'GET /v3/asm/suppressions/global/any%40example.com';

  it.each([
    { case: 'suppressed nowhere', group: [], global: {}, expected: false },
    {
      case: 'suppressed in the marketing group',
      group: ['any@example.com'],
      global: {},
      expected: true,
    },
    {
      case: 'unsubscribed from all email',
      group: [],
      global: { recipient_email: 'any@example.com' },
      expected: true,
    },
  ])('returns $expected for an address $case', async ({ group, global, expected }) => {
    answerByRoute({
      [SEARCH_GROUP]: () => Response.json(group),
      [READ_GLOBAL]: () => Response.json(global),
    });

    await expect(isSuppressedForMarketing('any@example.com')).resolves.toBe(expected);
  });

  it('searches the marketing group for the address', async () => {
    answerByRoute({
      [SEARCH_GROUP]: () => Response.json([]),
      [READ_GLOBAL]: () => Response.json({}),
    });

    await isSuppressedForMarketing('any@example.com');

    const search = mockFetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(search![1]!.body as string)).toStrictEqual({
      recipient_emails: ['any@example.com'],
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
