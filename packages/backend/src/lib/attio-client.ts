import { Stage } from '@filone/shared';

/**
 * The Attio REST API calls the website forms make. Attio is the record of every
 * lead: a form submission becomes a person, an entry on the form's list, and a
 * note with what they wrote.
 *
 * Every call throws an {@link AttioRequestError} on failure, carrying Attio's
 * status and message but never the request headers, which hold the key.
 *
 * See https://docs.attio.com/rest-api/overview
 */

const ATTIO_API_URL = 'https://api.attio.com';

/** Each call is one step of a form submission someone is waiting on. */
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * The custom attributes on Attio's people object that the forms write. They are
 * created by hand in Attio (sc-1825); a slug here that Attio does not have fails
 * the submission, so a rename there changes this too.
 */
export const ATTIO_PERSON_ATTRIBUTES = {
  consentAt: 'form_consent_at',
  marketingOptInAt: 'marketing_opt_in_at',
  /** When the person last turned marketing email off (sc-1272). */
  marketingOptOutAt: 'marketing_opt_out_at',
  landingPage: 'landing_page',
  referrer: 'referrer',
  utmSource: 'utm_source',
  utmMedium: 'utm_medium',
  utmCampaign: 'utm_campaign',
  utmTerm: 'utm_term',
  utmContent: 'utm_content',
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
  /** Written only when present, so a caller that has no name keeps Attio's. */
  name?: string;
  /** Written only when present, so a form that lacks one leaves Attio's value alone. */
  attributes: Partial<Record<AttioPersonAttribute, string | undefined>>;
}

/**
 * Create the person with this email address, or update the one that has it.
 * Returns their record id.
 */
export async function assertPerson(fields: PersonFields): Promise<string> {
  const values: Record<string, unknown> = {
    email_addresses: [{ email_address: fields.email }],
  };
  if (fields.name) {
    const { firstName, lastName } = splitName(fields.name);
    values.name = [{ first_name: firstName, last_name: lastName, full_name: fields.name }];
  }
  for (const [key, value] of Object.entries(fields.attributes)) {
    if (value === undefined) continue;
    // `Object.entries` widens the key to string; `PersonFields` admits only
    // the keys of ATTIO_PERSON_ATTRIBUTES.
    values[ATTIO_PERSON_ATTRIBUTES[key as AttioPersonAttribute]] = value;
  }

  const body = await request<{ data: { id: { record_id: string } } }>(
    'assert person',
    'PUT',
    '/v2/objects/people/records?matching_attribute=email_addresses',
    { data: { values } },
  );
  return body.data.id.record_id;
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

/** Whether the person already has an entry on `list` (a list slug or id). */
export async function hasListEntry(list: string, personRecordId: string): Promise<boolean> {
  const body = await request<{ data: unknown[] }>(
    'find list entry',
    'POST',
    `/v2/lists/${encodeURIComponent(list)}/entries/query`,
    {
      filter: {
        path: [
          [list, 'parent_record'],
          ['people', 'record_id'],
        ],
        constraints: { value: personRecordId },
      },
      limit: 1,
    },
  );
  return body.data.length > 0;
}

/** Put the person on `list`, or leave their existing entry as it is. */
export async function addListEntry(list: string, personRecordId: string): Promise<void> {
  await request('add list entry', 'PUT', `/v2/lists/${encodeURIComponent(list)}/entries`, {
    data: { parent_record_id: personRecordId, parent_object: 'people', entry_values: {} },
  });
}

/** Add a Markdown note to the person's record. */
export async function addPersonNote(
  personRecordId: string,
  title: string,
  markdown: string,
): Promise<void> {
  await request('add note', 'POST', '/v2/notes', {
    data: {
      parent_object: 'people',
      parent_record_id: personRecordId,
      title,
      format: 'markdown',
      content: markdown,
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
