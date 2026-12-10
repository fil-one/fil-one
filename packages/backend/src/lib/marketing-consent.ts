import { assertPerson, isAttioEnabled } from './attio-client.ts';

/**
 * Mirror a marketing email choice onto the person's Attio record, as the time
 * they opted in or the time they opted out. Attio keeps both, so the later of
 * the two is the current choice and the earlier one stays as history.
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

  const at = choice.at.toISOString();
  await assertPerson({
    email: choice.email,
    attributes: choice.optedIn ? { marketingOptInAt: at } : { marketingOptOutAt: at },
  });
}
