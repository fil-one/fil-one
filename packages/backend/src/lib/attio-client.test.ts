import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

vi.mock('sst', () => sstResourceMock({ AttioApiKey: { value: 'any-attio-key' } }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import {
  AttioRequestError,
  addPersonNote,
  assertPerson,
  createListEntry,
  getPersonMarketingConsent,
  splitName,
} from './attio-client.ts';

function answer(body: unknown, status = 200): void {
  // A new Response per call: a body can be read only once.
  mockFetch.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
}

function sentRequest(call = 0): { url: string; method: string | undefined; body: unknown } {
  const [url, init] = mockFetch.mock.calls[call]!;
  return { url, method: init?.method, body: JSON.parse(init!.body as string) };
}

/** Attio's answer to the upsert, for a person who has a name or has none. */
function upsertedPerson(name: unknown[]) {
  return { data: { id: { record_id: 'any-record' }, values: { name } } };
}

const anyStoredName = [{ first_name: 'any-first', last_name: 'any-last', full_name: 'any-full' }];

describe('splitName', () => {
  it.each([
    ['Ada', { firstName: 'Ada', lastName: '' }],
    ['Ada Lovelace', { firstName: 'Ada', lastName: 'Lovelace' }],
    ['  Ada   King  Lovelace ', { firstName: 'Ada', lastName: 'King Lovelace' }],
  ])('splits %j into a first name and the rest', (name, expected) => {
    expect(splitName(name)).toStrictEqual(expected);
  });
});

describe('assertPerson', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('upserts the person by email address without a name, keeps their other addresses, and returns their record id', async () => {
    answer(upsertedPerson(anyStoredName));

    const recordId = await assertPerson({
      email: 'any@example.com',
      name: 'Ada Lovelace',
      attributes: {},
    });

    expect(recordId).toBe('any-record');
    expect(sentRequest()).toStrictEqual({
      url: 'https://api.attio.com/v2/objects/people/records?matching_attribute=email_addresses&multiselect_values=add',
      method: 'PUT',
      body: { data: { values: { email_addresses: [{ email_address: 'any@example.com' }] } } },
    });
  });

  it('leaves the name alone when the person already has one', async () => {
    answer(upsertedPerson(anyStoredName));

    await assertPerson({ email: 'any@example.com', name: 'Ada Lovelace', attributes: {} });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('writes the name when the person has none', async () => {
    answer(upsertedPerson([]));

    await assertPerson({ email: 'any@example.com', name: 'Ada Lovelace', attributes: {} });

    expect(sentRequest(1)).toStrictEqual({
      url: 'https://api.attio.com/v2/objects/people/records/any-record',
      method: 'PATCH',
      body: {
        data: {
          values: {
            name: [{ first_name: 'Ada', last_name: 'Lovelace', full_name: 'Ada Lovelace' }],
          },
        },
      },
    });
  });

  it('leaves the name alone when the caller has none', async () => {
    answer({ data: { id: { record_id: 'any-record' } } });

    await assertPerson({
      email: 'any@example.com',
      attributes: { marketingOptOutAt: '2026-12-10T00:00:00.000Z' },
    });

    expect(sentRequest().body).toStrictEqual({
      data: {
        values: {
          email_addresses: [{ email_address: 'any@example.com' }],
          marketing_opt_out_at: '2026-12-10T00:00:00.000Z',
        },
      },
    });
  });

  it('writes each given attribute under its Attio slug and leaves out the absent ones', async () => {
    answer(upsertedPerson(anyStoredName));

    await assertPerson({
      email: 'any@example.com',
      name: 'any-name',
      attributes: { marketingOptInAt: '2026-12-10T00:00:00.000Z', marketingOptOutAt: undefined },
    });

    const { values } = (sentRequest().body as { data: { values: Record<string, unknown> } }).data;
    expect(values).toMatchObject({ marketing_opt_in_at: '2026-12-10T00:00:00.000Z' });
    expect(values).not.toHaveProperty('marketing_opt_out_at');
  });

  it('sends the key as a bearer token', async () => {
    answer(upsertedPerson(anyStoredName));

    await assertPerson({ email: 'any@example.com', name: 'any-name', attributes: {} });

    expect(mockFetch.mock.calls[0]![1]!.headers).toMatchObject({
      Authorization: 'Bearer any-attio-key',
    });
  });

  it("throws Attio's status and message when Attio refuses the write", async () => {
    mockFetch.mockResolvedValue(new Response('{"message":"Unknown attribute"}', { status: 400 }));

    await expect(
      assertPerson({ email: 'any@example.com', name: 'any-name', attributes: {} }),
    ).rejects.toMatchObject({
      name: 'AttioRequestError',
      operation: 'assert person',
      status: 400,
      detail: '{"message":"Unknown attribute"}',
    });
  });

  it('throws without a status when Attio never answers', async () => {
    mockFetch.mockRejectedValue(new Error('any network error'));

    const error = await assertPerson({
      email: 'any@example.com',
      name: 'any-name',
      attributes: {},
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AttioRequestError);
    expect(error).toMatchObject({ status: undefined });
  });
});

describe('createListEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a new entry with the given values, leaving out the empty ones', async () => {
    answer({ data: {} });

    await createListEntry('any-list', 'any-record', {
      any_text: 'any-value',
      any_select: ['any-option'],
      any_empty: '',
      any_empty_select: [],
      any_absent: undefined,
    });

    expect(sentRequest()).toStrictEqual({
      url: 'https://api.attio.com/v2/lists/any-list/entries',
      method: 'POST',
      body: {
        data: {
          parent_record_id: 'any-record',
          parent_object: 'people',
          entry_values: { any_text: 'any-value', any_select: ['any-option'] },
        },
      },
    });
  });
});

describe('addPersonNote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds the note as plain text, so Attio reads none of it as formatting', async () => {
    answer({ data: {} });

    await addPersonNote('any-record', 'any-title', '# any-text');

    expect(sentRequest()).toStrictEqual({
      url: 'https://api.attio.com/v2/notes',
      method: 'POST',
      body: {
        data: {
          parent_object: 'people',
          parent_record_id: 'any-record',
          title: 'any-title',
          format: 'plaintext',
          content: '# any-text',
        },
      },
    });
  });
});

describe('getPersonMarketingConsent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns when the person last opted in and out', async () => {
    answer({
      data: [
        {
          values: {
            marketing_opt_in_at: [{ value: '2026-01-01T00:00:00.000Z' }],
            marketing_opt_out_at: [{ value: '2026-02-01T00:00:00.000Z' }],
          },
        },
      ],
    });

    await expect(getPersonMarketingConsent('any@example.com')).resolves.toStrictEqual({
      marketingOptInAt: '2026-01-01T00:00:00.000Z',
      marketingOptOutAt: '2026-02-01T00:00:00.000Z',
    });
    expect(sentRequest()).toStrictEqual({
      url: 'https://api.attio.com/v2/objects/people/records/query',
      method: 'POST',
      body: { filter: { email_addresses: 'any@example.com' }, limit: 1 },
    });
  });

  it('returns no times when Attio has no such person', async () => {
    answer({ data: [] });

    await expect(getPersonMarketingConsent('any@example.com')).resolves.toStrictEqual({
      marketingOptInAt: undefined,
      marketingOptOutAt: undefined,
    });
  });
});
