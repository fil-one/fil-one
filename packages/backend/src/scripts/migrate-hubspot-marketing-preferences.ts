import pRetry, { type Options as RetryOptions } from 'p-retry';
import {
  AttioRequestError,
  getPersonMarketingConsent,
  isAttioEnabled,
} from '../lib/attio-client.ts';
import type { MarketingConsentTimes } from '../lib/attio-client.ts';
import type { HubSpotMarketingStatus } from '../lib/hubspot-client.ts';
import { getMarketingSubscriptionStatus, listContactEmails } from '../lib/hubspot-client.ts';
import { recordMarketingConsent } from '../lib/marketing-consent.ts';
import type { MarketingContactResult } from '../lib/sendgrid-marketing.ts';
import {
  getSuppressedInMarketingGroup,
  isMarketingListSet,
  isSendGridMarketingEnabled,
  SendGridRequestError,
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
 * A SUBSCRIBED contact already suppressed in the marketing group is skipped
 * too, whatever Attio says: the suppression is an opt-out, and Attio can lack
 * it when its write failed or its webhook event never arrived.
 *
 * A dry run by default: it reads and reports, and writes nothing. Run it in a
 * shell linked to production's secrets. Every stage reads the same HubSpot
 * portal, so --apply on staging would copy real contacts into staging's
 * SendGrid and Attio:
 *
 *   FILONE_STAGE=production pnpm sst shell --stage production -- \
 *     node packages/backend/src/scripts/migrate-hubspot-marketing-preferences.ts [--apply]
 *
 * Safe to run again: each write sets the state it describes, and an opt-out
 * made since the last run is kept.
 */

/**
 * Rides out rate limits and outages, which a run over every contact can meet.
 * Only here: the console's request handlers make the same calls within a
 * Lambda timeout that has no room for a backoff.
 */
const MIGRATION_RETRY: RetryOptions = { retries: 4 };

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
  /** HubSpot held an opt-in, but SendGrid's marketing group suppresses the address. */
  suppressionKept: number;
  /** Addresses whose read or write failed, to retry or fix by hand. */
  failed: string[];
}

export async function migrateMarketingPreferences(options: {
  apply: boolean;
  now?: Date;
  retry?: RetryOptions;
}): Promise<MigrationReport> {
  // An opt-in moved without a list would be counted, and recorded in Attio, but
  // add nobody to the list marketing sends go to
  if (options.apply && !(await isMarketingListSet())) {
    throw new Error('Set SendGridMarketingListId on this stage before running with --apply.');
  }
  const { apply, now = new Date(), retry = MIGRATION_RETRY } = options;
  const report: MigrationReport = {
    contacts: 0,
    optedIn: 0,
    optedOut: 0,
    newerChoiceKept: 0,
    suppressionKept: 0,
    failed: [],
  };

  for await (const page of listContactEmails()) {
    // A few at a time: HubSpot and Attio both limit request rates.
    for (let i = 0; i < page.length; i += 5) {
      await Promise.all(
        page.slice(i, i + 5).map((email) => migrateOne(email, { apply, now, retry }, report)),
      );
    }
  }
  return report;
}

async function migrateOne(
  email: string,
  { apply, now, retry }: { apply: boolean; now: Date; retry: RetryOptions },
  report: MigrationReport,
): Promise<void> {
  report.contacts += 1;
  try {
    const hubspot = await getMarketingSubscriptionStatus(email);
    if (hubspot?.status !== 'SUBSCRIBED' && hubspot?.status !== 'UNSUBSCRIBED') return;

    const attio: MarketingConsentTimes = isAttioEnabled()
      ? await retryRequest(() => getPersonMarketingConsent(email), retry)
      : { marketingOptInAt: undefined, marketingOptOutAt: undefined };
    const move = getMarketingMove(hubspot, attio, now);
    if (!move) {
      report.newerChoiceKept += 1;
      return;
    }

    if (move.optedIn && (await isSuppressed(email, retry))) {
      report.suppressionKept += 1;
      return;
    }

    if (apply && !(await applyMove(email, move, retry))) {
      report.failed.push(email);
      return;
    }
    if (move.optedIn) report.optedIn += 1;
    else report.optedOut += 1;
  } catch (err) {
    console.error('[migrate-marketing] Failed', { email, error: err });
    report.failed.push(email);
  }
}

/** Write the move to SendGrid and then Attio. False when SendGrid refused the list add. */
async function applyMove(
  email: string,
  { optedIn, at }: MarketingMove,
  retry: RetryOptions,
): Promise<boolean> {
  if (optedIn) {
    const result = await subscribeWithRetry(email, retry);
    if (!result.added) {
      console.error('[migrate-marketing] Not added to the marketing list', {
        email,
        reason: result.reason,
      });
      return false;
    }
  } else {
    await retryRequest(() => unsubscribeFromMarketing([email]), retry);
  }
  await retryRequest(() => recordMarketingConsent({ email, optedIn, at }), retry);
  return true;
}

async function isSuppressed(email: string, retry: RetryOptions): Promise<boolean> {
  if (!isSendGridMarketingEnabled()) return false;
  const suppressed = await retryRequest(() => getSuppressedInMarketingGroup([email]), retry);
  return suppressed.length > 0;
}

/**
 * Subscribe the address, retrying the list add too. The add never throws: a
 * refused or failed one comes back as a result, and still does here once the
 * retries are spent.
 */
async function subscribeWithRetry(
  email: string,
  retry: RetryOptions,
): Promise<MarketingContactResult> {
  let result: MarketingContactResult | undefined;
  try {
    return await retryRequest(async () => {
      result = undefined;
      result = await subscribeToMarketing({ email });
      if (!result.added && result.reason !== 'stage_has_no_marketing_list') {
        const status = result.reason === 'rejected' ? result.status : undefined;
        throw new SendGridRequestError('add contact', status, result.reason);
      }
      return result;
    }, retry);
  } catch (err) {
    if (result) return result;
    throw err;
  }
}

/** Run a SendGrid or Attio call again after a 429, a 5xx or no answer. */
function retryRequest<T>(call: () => Promise<T>, retry: RetryOptions): Promise<T> {
  return pRetry(call, { ...retry, shouldRetry: ({ error }) => isTransientFailure(error) });
}

function isTransientFailure(error: Error): boolean {
  if (!(error instanceof SendGridRequestError || error instanceof AttioRequestError)) return false;
  return error.status === undefined || error.status === 429 || error.status >= 500;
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
