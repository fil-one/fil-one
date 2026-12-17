import { getPersonMarketingConsent, isAttioEnabled } from '../lib/attio-client.ts';
import type { MarketingConsentTimes } from '../lib/attio-client.ts';
import type { HubSpotMarketingStatus } from '../lib/hubspot-client.ts';
import { getMarketingSubscriptionStatus, listContactEmails } from '../lib/hubspot-client.ts';
import { recordMarketingConsent } from '../lib/marketing-consent.ts';
import {
  isMarketingListSet,
  subscribeToMarketing,
  unsubscribeFromMarketing,
} from '../lib/sendgrid-marketing.ts';

/**
 * One-off move of marketing email choices out of HubSpot (sc-1272). Before the
 * console toggle switched to SendGrid, HubSpot's marketing subscription type
 * held each person's choice. This carries every SUBSCRIBED and UNSUBSCRIBED
 * status into SendGrid, which decides what is sent, and into Attio, which
 * records it:
 *
 * - SUBSCRIBED: on the marketing list, not suppressed in the marketing group,
 *   and opted in on Attio at HubSpot's time.
 * - UNSUBSCRIBED: suppressed in the marketing group, and opted out on Attio at
 *   HubSpot's time.
 *
 * A choice Attio already holds that is newer than HubSpot's, such as a
 * waitlist opt-in made after a HubSpot unsubscribe, wins and the HubSpot one
 * is skipped. Contacts who never chose are left alone.
 *
 * A dry run by default: it reads and reports, and writes nothing. Run it in a
 * shell linked to the stage's secrets:
 *
 *   FILONE_STAGE=staging pnpm sst shell --stage staging -- \
 *     node packages/backend/src/scripts/migrate-hubspot-marketing-preferences.ts [--apply]
 *
 * Safe to run again: each write sets the state it describes.
 */

export type MarketingMove = { optedIn: boolean; at: Date };

/**
 * What a HubSpot status moves into SendGrid and Attio, or undefined when it
 * moves nothing: no choice was made, or Attio holds a newer one.
 */
export function getMarketingMove(
  hubspot: HubSpotMarketingStatus | undefined,
  attio: MarketingConsentTimes,
  now: Date,
): MarketingMove | undefined {
  if (hubspot?.status !== 'SUBSCRIBED' && hubspot?.status !== 'UNSUBSCRIBED') return undefined;

  const at = hubspot.timestamp ? new Date(hubspot.timestamp) : now;
  const newestAttioChoice = Math.max(
    attio.marketingOptInAt ? Date.parse(attio.marketingOptInAt) : 0,
    attio.marketingOptOutAt ? Date.parse(attio.marketingOptOutAt) : 0,
  );
  if (newestAttioChoice > at.getTime()) return undefined;

  return { optedIn: hubspot.status === 'SUBSCRIBED', at };
}

export interface MigrationReport {
  contacts: number;
  optedIn: number;
  optedOut: number;
  /** HubSpot held a choice, but Attio holds a newer one. */
  newerChoiceKept: number;
  /** Addresses whose read or write failed, to retry or fix by hand. */
  failed: string[];
}

export async function migrateMarketingPreferences(options: {
  apply: boolean;
  now?: Date;
}): Promise<MigrationReport> {
  // An opt-in moved without a list would be counted, and recorded in Attio, but
  // add nobody to the list marketing sends go to
  if (options.apply && !(await isMarketingListSet())) {
    throw new Error('Set SendGridMarketingListId on this stage before running with --apply.');
  }
  const now = options.now ?? new Date();
  const report: MigrationReport = {
    contacts: 0,
    optedIn: 0,
    optedOut: 0,
    newerChoiceKept: 0,
    failed: [],
  };

  for await (const page of listContactEmails()) {
    // A few at a time: HubSpot and Attio both limit request rates.
    for (let i = 0; i < page.length; i += 5) {
      await Promise.all(
        page.slice(i, i + 5).map((email) => migrateOne(email, options.apply, now, report)),
      );
    }
  }
  return report;
}

async function migrateOne(
  email: string,
  apply: boolean,
  now: Date,
  report: MigrationReport,
): Promise<void> {
  report.contacts += 1;
  try {
    const hubspot = await getMarketingSubscriptionStatus(email);
    if (hubspot?.status !== 'SUBSCRIBED' && hubspot?.status !== 'UNSUBSCRIBED') return;

    const attio: MarketingConsentTimes = isAttioEnabled()
      ? await getPersonMarketingConsent(email)
      : { marketingOptInAt: undefined, marketingOptOutAt: undefined };
    const move = getMarketingMove(hubspot, attio, now);
    if (!move) {
      report.newerChoiceKept += 1;
      return;
    }

    if (apply) {
      if (move.optedIn) {
        // The list add does not throw: a refused or failed add comes back as a result
        const result = await subscribeToMarketing({ email });
        if (!result.added) {
          console.error('[migrate-marketing] Not added to the marketing list', {
            email,
            reason: result.reason,
          });
          report.failed.push(email);
          return;
        }
      } else {
        await unsubscribeFromMarketing([email]);
      }
      await recordMarketingConsent({ email, optedIn: move.optedIn, at: move.at });
    }
    if (move.optedIn) report.optedIn += 1;
    else report.optedOut += 1;
  } catch (err) {
    console.error('[migrate-marketing] Failed', { email, error: err });
    report.failed.push(email);
  }
}

// ── CLI entry point ──────────────────────────────────────────────────────

const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMainModule) {
  if (!process.env.FILONE_STAGE) {
    console.error('Set FILONE_STAGE to the stage the sst shell is linked to.');
    process.exit(1);
  }
  const apply = process.argv.includes('--apply');
  console.log(apply ? 'Applying HubSpot marketing choices' : 'Dry run: nothing is written');

  const report = await migrateMarketingPreferences({ apply });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.failed.length > 0 ? 1 : 0);
}
