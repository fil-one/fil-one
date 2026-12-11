import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

// A shared object, so a test can swap the list ID for the placeholder.
const marketingListId = vi.hoisted(() => ({ value: 'any-list-id' }));

vi.mock('sst', () =>
  sstResourceMock({
    SendGridApiKey: { value: 'any-sendgrid-key' },
    SendGridMarketingListId: marketingListId,
  }),
);

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import { addMarketingContact, MARKETING_LIST_ID_PLACEHOLDER } from './sendgrid-marketing.ts';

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
