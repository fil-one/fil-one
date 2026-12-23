import { Stage } from '@filone/shared';

/**
 * The Attio REST API calls the console makes. Attio is the record of every
 * lead and customer; the console writes each person's marketing email choice
 * there, and its forms as list entries and notes. filone.com's forms write to the same people from their own Vercel
 * functions (fil-one/website, api/_lib/attio.ts).
 *
 * Every call throws an {@link AttioRequestError} on failure, carrying Attio's
 * status and message but never the request headers, which hold the key.
 *
 * See https://docs.attio.com/rest-api/overview
 */

const ATTIO_API_URL = 'https://api.attio.com';

/** Each call is one step of a request someone is waiting on. */
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * The custom attributes on Attio's people object that the console writes. They
 * are created by hand in Attio (sc-1825); a slug here that Attio does not have
 * fails the write, so a rename there changes this too.
 */
export const ATTIO_PERSON_ATTRIBUTES = {
  marketingOptInAt: 'marketing_opt_in_at',
  /** When the person last turned marketing email off (sc-1272). */
  marketingOptOutAt: 'marketing_opt_out_at',
} as const;

export type AttioPersonAttribute = keyof typeof ATTIO_PERSON_ATTRIBUTES;

/**
 * Whether this stage writes to Attio. `AttioApiKey` exists only on staging and
 * production (sst.config.ts), as the SendGrid key does, so a developer's stack
 * or a PR stack never adds test people to the CRM.
 */
export function isAttioEnabled(): boolean {
  const stage = process.env.FILONE_STAGE;
  return stage === Stage.Production || stage === Stage.Staging;
}

export class AttioRequestError extends Error {
  readonly operation: string;
  /** Attio's HTTP status, or undefined when the request got no answer. */
  readonly status: number | undefined;
  readonly detail: string;

  constructor(operation: string, status: number | undefined, detail: string) {
    super(`Attio ${operation} failed${status === undefined ? '' : ` (${status})`}: ${detail}`);
    this.name = 'AttioRequestError';
    this.operation = operation;
    this.status = status;
    this.detail = detail;
  }
}

export interface PersonFields {
  email: string;
  /**
   * Written only when given and the person has no name yet, so neither a
   * caller without one nor a later submission changes the name Attio holds.
   */
  name?: string;
  /** Written only when present, so a caller that lacks one leaves Attio's value alone. */
  attributes: Partial<Record<AttioPersonAttribute, string | undefined>>;
}

/**
 * Create the person with this email address, or update the one that has it.
 * Returns their record id.
 *
 * The name is written only when the record has none, so a request cannot
 * rename someone Attio already knows. Attio's upsert has no "only if
 * empty" option, so the name goes in a second write once the upsert shows the
 * record has none.
 *
 * `multiselect_values=add` keeps the person's other email addresses: by default
 * the upsert replaces the whole list with the one address sent here.
 */
export async function assertPerson(fields: PersonFields): Promise<string> {
  const values: Record<string, unknown> = {
    email_addresses: [{ email_address: fields.email }],
  };
  for (const [key, value] of Object.entries(fields.attributes)) {
    if (value === undefined) continue;
    // `Object.entries` widens the key to string; `PersonFields` admits only
    // the keys of ATTIO_PERSON_ATTRIBUTES.
    values[ATTIO_PERSON_ATTRIBUTES[key as AttioPersonAttribute]] = value;
  }

  const body = await request<{
    data: { id: { record_id: string }; values: { name?: unknown[] } };
  }>(
    'assert person',
    'PUT',
    '/v2/objects/people/records?matching_attribute=email_addresses&multiselect_values=add',
    { data: { values } },
  );
  const recordId = body.data.id.record_id;

  if (fields.name && !body.data.values.name?.length) {
    const { firstName, lastName } = splitName(fields.name);
    await request('name person', 'PATCH', `/v2/objects/people/records/${recordId}`, {
      data: {
        values: {
          name: [{ first_name: firstName, last_name: lastName, full_name: fields.name }],
        },
      },
    });
  }
  return recordId;
}

export interface MarketingConsentTimes {
  marketingOptInAt: string | undefined;
  marketingOptOutAt: string | undefined;
}

/**
 * When the person with this email address last opted in to and out of
 * marketing email, as Attio records it. Both undefined when Attio has no such
 * person.
 */
export async function getPersonMarketingConsent(email: string): Promise<MarketingConsentTimes> {
  const body = await request<{ data: { values: Record<string, Array<{ value?: string }>> }[] }>(
    'find person',
    'POST',
    '/v2/objects/people/records/query',
    { filter: { email_addresses: email }, limit: 1 },
  );
  const values = body.data[0]?.values ?? {};
  // A timestamp attribute holds its current value as the first of its values.
  return {
    marketingOptInAt: values[ATTIO_PERSON_ATTRIBUTES.marketingOptInAt]?.[0]?.value,
    marketingOptOutAt: values[ATTIO_PERSON_ATTRIBUTES.marketingOptOutAt]?.[0]?.value,
  };
}

/**
 * A value for a list entry attribute: text, a select option's title, or the
 * titles of a multi-select's options. Attio matches a select by its title.
 */
export type ListEntryValue = string | string[];

/**
 * Add a new entry for the person on `list`, even when they already have one:
 * the console forms are one request each, and each submission keeps its own
 * answers. Undefined and empty values are left out.
 */
export async function createListEntry(
  list: string,
  personRecordId: string,
  entryValues: Record<string, ListEntryValue | undefined>,
): Promise<void> {
  const values: Record<string, ListEntryValue> = {};
  for (const [key, value] of Object.entries(entryValues)) {
    if (value !== undefined && value.length > 0) values[key] = value;
  }
  await request('create list entry', 'POST', `/v2/lists/${encodeURIComponent(list)}/entries`, {
    data: { parent_record_id: personRecordId, parent_object: 'people', entry_values: values },
  });
}

/**
 * Add a note to the person's record. The text is plain: Attio would read
 * Markdown in what the person typed as formatting.
 */
export async function addPersonNote(
  personRecordId: string,
  title: string,
  text: string,
): Promise<void> {
  await request('add note', 'POST', '/v2/notes', {
    data: {
      parent_object: 'people',
      parent_record_id: personRecordId,
      title,
      format: 'plaintext',
      content: text,
    },
  });
}

/**
 * Attio stores first and last names apart. A single word is a first name; the
 * first word is the first name and the rest the last name otherwise, which
 * suits most names and leaves the full name, written alongside, intact for
 * the rest.
 */
export function splitName(name: string): { firstName: string; lastName: string } {
  const [firstName = '', ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(' ') };
}

async function request<T>(
  operation: string,
  method: string,
  path: string,
  body: unknown,
): Promise<T> {
  // Imported here rather than at module scope, as in mailer.ts: the key exists
  // only on staging and production, and importing this module must not fail
  // on the stages without it.
  const { Resource } = await import('sst');

  let response: Response;
  try {
    response = await fetch(`${ATTIO_API_URL}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${Resource.AttioApiKey.value}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new AttioRequestError(operation, undefined, String(err));
  }

  if (!response.ok) {
    // Attio's error body says what was wrong (an unknown attribute, a missing
    // list) and never echoes the key.
    throw new AttioRequestError(operation, response.status, await response.text());
  }
  return (await response.json()) as T;
}
