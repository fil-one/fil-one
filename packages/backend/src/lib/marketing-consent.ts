import type { MarketingConsentTimes } from './attio-client.ts';
import { assertPerson, getPersonMarketingConsent, isAttioEnabled } from './attio-client.ts';
import { isSendGridMarketingEnabled, isSuppressedForMarketing } from './sendgrid-marketing.ts';

/**
 * Mirror a marketing email choice onto the person's Attio record, as the time
 * they opted in or the time they opted out. Attio keeps both, so the later of
 * the two is the current choice and the earlier one stays as history.
 *
 * A choice older than the one Attio already holds for the same attribute is
 * not written, so a delayed or redelivered SendGrid event cannot move a
 * timestamp backwards and make an older choice look current. The read and the
 * write are separate requests, so two writes for one person at the same moment
 * can still race; the SendGrid queue (lib/marketing-consent-queue.ts) runs one
 * change per person at a time.
 *
 * Attio is the record of consent; SendGrid (lib/sendgrid-marketing.ts) is what
 * decides whether marketing email is sent. Creates the person when Attio has
 * none with this address. Throws an `AttioRequestError` on failure; does
 * nothing on a stage that writes no Attio records.
 */
export async function recordMarketingConsent(choice: {
  email: string;
  optedIn: boolean;
  at: Date;
}): Promise<void> {
  if (!isAttioEnabled()) return;

  const recorded = await getPersonMarketingConsent(choice.email);
  const recordedAt = choice.optedIn ? recorded.marketingOptInAt : recorded.marketingOptOutAt;
  if (recordedAt !== undefined && Date.parse(recordedAt) >= choice.at.getTime()) return;

  const at = choice.at.toISOString();
  await assertPerson({
    email: choice.email,
    attributes: choice.optedIn ? { marketingOptInAt: at } : { marketingOptOutAt: at },
  });
}

/**
 * Whether the person has marketing email turned on, for the Settings toggle.
 *
 * A suppression in SendGrid, in the marketing group or for all email, means
 * off, whatever Attio says: it is what stops the sends, and an unsubscribe link
 * sets it before its webhook event reaches Attio. Otherwise Attio decides: on
 * when the person's latest opt-in is newer than their latest opt-out.
 *
 * Neither read needs the marketing list or Marketing Campaigns, so the answer
 * is right before the list exists. False on a stage with no Attio or SendGrid
 * marketing group. Throws an `AttioRequestError` or a `SendGridRequestError`
 * when either cannot answer.
 */
export async function isOptedInToMarketing(email: string): Promise<boolean> {
  if (!isAttioEnabled() || !isSendGridMarketingEnabled()) return false;

  const [consent, suppressed] = await Promise.all([
    getPersonMarketingConsent(email),
    isSuppressedForMarketing(email),
  ]);
  return !suppressed && isLatestChoiceOptIn(consent);
}

function isLatestChoiceOptIn({ marketingOptInAt, marketingOptOutAt }: MarketingConsentTimes) {
  if (marketingOptInAt === undefined) return false;
  if (marketingOptOutAt === undefined) return true;
  return Date.parse(marketingOptInAt) > Date.parse(marketingOptOutAt);
}
