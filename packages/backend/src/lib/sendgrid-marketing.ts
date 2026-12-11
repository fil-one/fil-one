import { Stage } from '@filone/shared';
import { splitName } from './attio-client.ts';

/**
 * Adds people who opted in to marketing email to the SendGrid Marketing list
 * that marketing sends go to. Being on that list is the only way a form
 * signup receives marketing email: someone who leaves the opt-in box unticked
 * is never added. SendGrid puts an unsubscribe link in every marketing send
 * and keeps an address that unsubscribed suppressed, even if it is added to the
 * list again.
 *
 * Only staging and production have the key and the list (sst.config.ts); other
 * stages add nobody. On those two stages the list ID holds a placeholder until
 * we pay for Marketing Campaigns and create the list, and while it does, nobody
 * is added either. Attio keeps every opt-in, so the people who opted in in the
 * meantime can be added once the list exists.
 *
 * Adding never throws: the caller has already saved the signup, and a failure
 * leaves the person off the list, which sends them nothing. The failure is
 * logged so someone can add them by hand.
 */

const SENDGRID_CONTACTS_URL = 'https://api.sendgrid.com/v3/marketing/contacts';

/** The value the list ID secret holds until someone sets it (see sst.config.ts). */
export const MARKETING_LIST_ID_PLACEHOLDER = 'unset';

/** A hung request must not hold the form's request open. */
const REQUEST_TIMEOUT_MS = 5_000;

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

export async function addMarketingContact(person: {
  email: string;
  name: string;
}): Promise<MarketingContactResult> {
  const stage = process.env.FILONE_STAGE;
  if (stage !== Stage.Production && stage !== Stage.Staging) {
    console.log('[sendgrid-marketing] Stage has no marketing list', { stage });
    return { added: false, reason: 'stage_has_no_marketing_list' };
  }

  try {
    // Imported here rather than at module scope, as in mailer.ts: the secrets
    // exist only on staging and production.
    const { Resource } = await import('sst');
    const listId = Resource.SendGridMarketingListId.value;
    if (listId === MARKETING_LIST_ID_PLACEHOLDER) {
      console.log('[sendgrid-marketing] Marketing list ID is not set yet', { stage });
      return { added: false, reason: 'stage_has_no_marketing_list' };
    }
    const { firstName, lastName } = splitName(person.name);

    const response = await fetch(SENDGRID_CONTACTS_URL, {
      method: 'PUT',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${Resource.SendGridApiKey.value}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        list_ids: [listId],
        contacts: [{ email: person.email, first_name: firstName, last_name: lastName }],
      }),
    });

    if (!response.ok) {
      // SendGrid's reason, such as a key without the Marketing scope. Never the
      // Authorization header, and not the address: the person is logged by the
      // caller's signup, not here.
      console.error('[sendgrid-marketing] SendGrid refused the contact', {
        status: response.status,
        body: await response.text(),
      });
      return { added: false, reason: 'rejected', status: response.status };
    }
    return { added: true };
  } catch (err) {
    console.error('[sendgrid-marketing] SendGrid request failed', { error: err });
    return { added: false, reason: 'request_failed' };
  }
}
