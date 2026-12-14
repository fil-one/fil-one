import { Stage } from '@filone/shared';
import { splitName } from './attio-client.ts';

/**
 * SendGrid decides who receives marketing email. Two things together say
 * whether someone does:
 *
 * - The SendGrid Marketing list that marketing sends go to. Being on it is the
 *   only way to receive marketing email: a form signup who leaves the opt-in
 *   box unticked is never added.
 * - The marketing unsubscribe group (an ASM group). Every marketing send uses
 *   it, so its unsubscribe link adds the address to this group's suppressions,
 *   and SendGrid sends nothing in the group to a suppressed address, even after
 *   it is added to the list again. Transactional mail from mailer.ts is not in
 *   the group, so a marketing opt-out never stops it.
 *
 * So someone receives marketing email when they are on the list and not
 * suppressed in the group, and turning it back on has to clear the
 * suppression as well as add them to the list.
 *
 * Only staging and production have the key, the list and the group
 * (sst.config.ts); other stages call nothing. On those two stages the list ID
 * holds a placeholder until we pay for Marketing Campaigns and create the
 * list, and while it does, nobody is added. Attio keeps every opt-in, so the
 * people who opted in in the meantime can be added once the list exists.
 */

const SENDGRID_API_URL = 'https://api.sendgrid.com';

/** The value the list ID secret holds until someone sets it (see sst.config.ts). */
export const MARKETING_LIST_ID_PLACEHOLDER = 'unset';

/** A hung request must not hold the caller's request open. */
const REQUEST_TIMEOUT_MS = 5_000;

/** Whether this stage has a marketing list and group to read and write. */
export function isSendGridMarketingEnabled(): boolean {
  const stage = process.env.FILONE_STAGE;
  return stage === Stage.Production || stage === Stage.Staging;
}

export class SendGridRequestError extends Error {
  readonly operation: string;
  /** SendGrid's HTTP status, or undefined when the request got no answer. */
  readonly status: number | undefined;

  constructor(operation: string, status: number | undefined, detail: string) {
    super(`SendGrid ${operation} failed${status === undefined ? '' : ` (${status})`}: ${detail}`);
    this.name = 'SendGridRequestError';
    this.operation = operation;
    this.status = status;
  }
}

export type MarketingContactResult =
  /** SendGrid queued the contact to be added; it applies within minutes. */
  | { added: true }
  /**
   * No key or list on this stage, or the list ID is still the placeholder, so
   * nothing was attempted.
   */
  | { added: false; reason: 'stage_has_no_marketing_list' }
  /** SendGrid answered and refused. */
  | { added: false; reason: 'rejected'; status: number }
  /** The request never got an answer: a network error, or the timeout. */
  | { added: false; reason: 'request_failed' };

/**
 * Add the person to the marketing list. Never throws: a form caller has
 * already saved the signup, and a failure leaves the person off the list,
 * which sends them nothing. The failure is logged so someone can add them by
 * hand.
 *
 * Without a name, SendGrid keeps the names the contact already has.
 */
export async function addMarketingContact(person: {
  email: string;
  name?: string;
}): Promise<MarketingContactResult> {
  if (!isSendGridMarketingEnabled()) {
    console.log('[sendgrid-marketing] Stage has no marketing list', {
      stage: process.env.FILONE_STAGE,
    });
    return { added: false, reason: 'stage_has_no_marketing_list' };
  }

  try {
    const { Resource } = await import('sst');
    const listId = Resource.SendGridMarketingListId.value;
    if (listId === MARKETING_LIST_ID_PLACEHOLDER) {
      console.log('[sendgrid-marketing] Marketing list ID is not set yet', {
        stage: process.env.FILONE_STAGE,
      });
      return { added: false, reason: 'stage_has_no_marketing_list' };
    }
    const contact: Record<string, string> = { email: person.email };
    if (person.name) {
      const { firstName, lastName } = splitName(person.name);
      contact.first_name = firstName;
      contact.last_name = lastName;
    }

    await request('add contact', 'PUT', '/v3/marketing/contacts', {
      body: { list_ids: [listId], contacts: [contact] },
    });
    return { added: true };
  } catch (err) {
    if (err instanceof SendGridRequestError && err.status !== undefined) {
      // SendGrid's reason, such as a key without the Marketing scope. Never the
      // Authorization header, and not the address: the caller logs the person.
      console.error('[sendgrid-marketing] SendGrid refused the contact', { error: err });
      return { added: false, reason: 'rejected', status: err.status };
    }
    console.error('[sendgrid-marketing] SendGrid request failed', { error: err });
    return { added: false, reason: 'request_failed' };
  }
}

/**
 * Whether marketing email reaches this address: it is on the marketing list
 * and not suppressed in the marketing group. False on a stage with no list.
 * Throws a {@link SendGridRequestError} when SendGrid cannot answer.
 *
 * A contact added in the last few minutes may not show on the list yet:
 * SendGrid applies additions as a background job.
 */
export async function isSubscribedToMarketing(email: string): Promise<boolean> {
  if (!isSendGridMarketingEnabled()) return false;

  const [listIds, suppressed] = await Promise.all([
    getContactListIds(email),
    getSuppressedInMarketingGroup([email]),
  ]);
  const { Resource } = await import('sst');
  return listIds.includes(Resource.SendGridMarketingListId.value) && suppressed.length === 0;
}

/**
 * Turn marketing email on: clear the address's suppression in the marketing
 * group, then add it to the list. Throws a {@link SendGridRequestError} when
 * either step fails, so the caller can report that nothing changed for sure.
 * Does nothing on a stage with no list.
 */
export async function subscribeToMarketing(person: { email: string; name?: string }) {
  if (!isSendGridMarketingEnabled()) return;
  const { Resource } = await import('sst');

  // Answers 204 whether or not the address was suppressed.
  await request(
    'remove group suppression',
    'DELETE',
    `/v3/asm/groups/${Resource.SendGridMarketingGroupId.value}/suppressions/${encodeURIComponent(person.email)}`,
  );
  const result = await addMarketingContact(person);
  if (!result.added && result.reason !== 'stage_has_no_marketing_list') {
    throw new SendGridRequestError(
      'add contact',
      result.reason === 'rejected' ? result.status : undefined,
      result.reason,
    );
  }
}

/**
 * Turn marketing email off for these addresses by suppressing them in the
 * marketing group. They stay on the list, and transactional mail still
 * reaches them. Throws a {@link SendGridRequestError} on failure. Does nothing
 * on a stage with no group.
 */
export async function unsubscribeFromMarketing(emails: string[]): Promise<void> {
  if (!isSendGridMarketingEnabled() || emails.length === 0) return;
  const { Resource } = await import('sst');

  await request(
    'add group suppressions',
    'POST',
    `/v3/asm/groups/${Resource.SendGridMarketingGroupId.value}/suppressions`,
    { body: { recipient_emails: emails } },
  );
}

/** The marketing list ids the contact is on; none when SendGrid has no such contact. */
async function getContactListIds(email: string): Promise<string[]> {
  const body = await request<{
    result?: Record<string, { contact?: { list_ids?: string[] } }>;
  }>('search contacts', 'POST', '/v3/marketing/contacts/search/emails', {
    body: { emails: [email] },
    notFoundIsEmpty: true,
  });
  // SendGrid keys the result by the address as stored, which it lowercases.
  return (
    body?.result?.[email]?.contact?.list_ids ??
    body?.result?.[email.toLowerCase()]?.contact?.list_ids ??
    []
  );
}

/** The addresses among `emails` that are suppressed in the marketing group. */
export async function getSuppressedInMarketingGroup(emails: string[]): Promise<string[]> {
  const { Resource } = await import('sst');
  const body = await request<string[]>(
    'search group suppressions',
    'POST',
    `/v3/asm/groups/${Resource.SendGridMarketingGroupId.value}/suppressions/search`,
    { body: { recipient_emails: emails } },
  );
  return body ?? [];
}

/**
 * One SendGrid call. Returns the parsed JSON body, or undefined for an empty
 * one. `notFoundIsEmpty` treats a 404 as an empty answer: a contact search
 * that matches no contact can answer 404 rather than an empty result.
 */
async function request<T>(
  operation: string,
  method: string,
  path: string,
  options: { body?: unknown; notFoundIsEmpty?: boolean } = {},
): Promise<T | undefined> {
  // Imported here rather than at module scope, as in mailer.ts: the secrets
  // exist only on staging and production.
  const { Resource } = await import('sst');

  let response: Response;
  try {
    response = await fetch(`${SENDGRID_API_URL}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${Resource.SendGridApiKey.value}`,
        'Content-Type': 'application/json',
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch (err) {
    throw new SendGridRequestError(operation, undefined, String(err));
  }

  if (response.status === 404 && options.notFoundIsEmpty) return undefined;
  if (!response.ok) {
    // SendGrid's error body says what was wrong and never echoes the key.
    throw new SendGridRequestError(operation, response.status, await response.text());
  }
  const text = await response.text();
  return text ? (JSON.parse(text) as T) : undefined;
}
