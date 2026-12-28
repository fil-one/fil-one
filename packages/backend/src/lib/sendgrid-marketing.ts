import { Stage } from '@filone/shared';
import { splitName } from './attio-client.ts';

/**
 * SendGrid decides who receives marketing email. Two things together say
 * whether someone does:
 *
 * - The SendGrid Marketing list that marketing campaigns go to. Being on it is
 *   the only way to receive them: someone who has not opted in is never added.
 *   The trial emails marked as marketing (lib/trial-reminder-schedule.ts) do
 *   not use the list; everyone on a trial gets them unless suppressed.
 * - The marketing unsubscribe group (an ASM group). Every marketing send uses
 *   it, so its unsubscribe link adds the address to this group's suppressions,
 *   and SendGrid sends nothing in the group to a suppressed address, even after
 *   it is added to the list again. Mail from mailer.ts is in the group
 *   only when marked `isMarketing`. The rest is transactional, and a marketing
 *   opt-out never stops it.
 *
 * "Unsubscribe From All Emails" on SendGrid's preference page is recorded
 * elsewhere, in the global suppressions, and stops marketing email too.
 *
 * So someone receives marketing campaigns when they are on the list and
 * suppressed neither in the group nor globally, and turning marketing email
 * back on has to clear both suppressions as well as add them to the list.
 *
 * The console does not read the list to show someone's choice: the list ID
 * can be a placeholder (below) and the contact search needs Marketing
 * Campaigns. It reads the two suppressions and Attio's consent times instead
 * (lib/marketing-consent.ts).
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

/** Whether the marketing list ID secret holds a real list rather than the placeholder. */
export async function isMarketingListSet(): Promise<boolean> {
  if (!isSendGridMarketingEnabled()) return false;
  const { Resource } = await import('sst');
  return Resource.SendGridMarketingListId.value !== MARKETING_LIST_ID_PLACEHOLDER;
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
 * Add the person to the marketing list. Never throws: a failure leaves the
 * person off the list, which sends them nothing, and is logged so someone can
 * add them by hand.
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
 * Turn marketing email on: clear the address's suppression in the marketing
 * group and its global one, then add it to the list. Clearing the global one
 * lets every kind of email through again; while it stands, marketing email
 * cannot be on. Throws a {@link SendGridRequestError} when either suppression
 * cannot be cleared. The list add is best-effort: its result
 * is returned and logged rather than thrown, because Attio holds the opt-in
 * (lib/marketing-consent.ts) and anyone it missed can be added from there,
 * which is also how the people who opt in before the list exists get on it.
 * Does nothing on a stage with no list.
 */
export async function subscribeToMarketing(person: {
  email: string;
  name?: string;
}): Promise<MarketingContactResult> {
  if (!isSendGridMarketingEnabled()) {
    return { added: false, reason: 'stage_has_no_marketing_list' };
  }
  const { Resource } = await import('sst');

  await Promise.all([
    // Answers 204 whether or not the address was suppressed.
    request(
      'remove group suppression',
      'DELETE',
      `/v3/asm/groups/${Resource.SendGridMarketingGroupId.value}/suppressions/${encodeURIComponent(person.email)}`,
    ),
    removeGlobalSuppression(person.email),
  ]);
  return addMarketingContact(person);
}

async function removeGlobalSuppression(email: string): Promise<void> {
  try {
    await request(
      'remove global suppression',
      'DELETE',
      `/v3/asm/suppressions/global/${encodeURIComponent(email)}`,
    );
  } catch (err) {
    // Not suppressed globally, so there is nothing to clear
    if (err instanceof SendGridRequestError && err.status === 404) return;
    throw err;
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

/**
 * Whether SendGrid blocks marketing email to this address: suppressed in the
 * marketing group, or globally. Throws a {@link SendGridRequestError} when
 * either cannot be read.
 */
export async function isSuppressedForMarketing(email: string): Promise<boolean> {
  const { Resource } = await import('sst');
  const [inGroup, globally] = await Promise.all([
    request<string[]>(
      'search group suppressions',
      'POST',
      `/v3/asm/groups/${Resource.SendGridMarketingGroupId.value}/suppressions/search`,
      { body: { recipient_emails: [email] } },
    ),
    // Answers an empty object for an address that is not suppressed.
    request<{ recipient_email?: string }>(
      'read global suppression',
      'GET',
      `/v3/asm/suppressions/global/${encodeURIComponent(email)}`,
    ),
  ]);
  return (inGroup ?? []).length > 0 || globally?.recipient_email !== undefined;
}

/** One SendGrid call. Returns the parsed JSON body, or undefined for an empty one. */
async function request<T>(
  operation: string,
  method: string,
  path: string,
  options: { body?: unknown } = {},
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

  if (!response.ok) {
    // SendGrid's error body says what was wrong and never echoes the key.
    throw new SendGridRequestError(operation, response.status, await response.text());
  }
  const text = await response.text();
  return text ? (JSON.parse(text) as T) : undefined;
}
