import { Stage } from '@filone/shared';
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
  addMarketingContact,
  isMarketingListSet,
  isSendGridMarketingEnabled,
  isSuppressedForMarketing,
  SendGridRequestError,
  unsubscribeFromMarketing,
} from '../lib/sendgrid-marketing.ts';

/**
 * One-off move of marketing email choices out of HubSpot (sc-1272). Before the
 * console toggle switched to SendGrid, HubSpot's marketing subscription type
 * held each person's choice. This carries every SUBSCRIBED and UNSUBSCRIBED
 * status into SendGrid, which decides what is sent, and into Attio, which
 * records it:
 *
 * - SUBSCRIBED: on the marketing list, and opted in on Attio at HubSpot's time.
 * - UNSUBSCRIBED: suppressed in the marketing group, and opted out on Attio at
 *   HubSpot's time.
 *
 * When Attio holds a newer choice, that one wins: a newer opt-in leaves the
 * contact alone, and a newer opt-out is suppressed in SendGrid. A HubSpot
 * choice with no time cannot be shown to be newer, so any Attio choice wins
 * over it. With none, it moves dated at the time of the run and is counted as
 * undated. Contacts who never chose are left alone.
 *
 * A SUBSCRIBED contact SendGrid already suppresses, in the marketing group or
 * for all email, is skipped, whatever Attio says: the suppression is an
 * opt-out, and Attio can lack it when its write failed or its webhook event
 * never arrived. Nothing here clears a suppression, so an unsubscribe made
 * while the script runs stands.
 *
 * Before the first --apply, check that a contact who unsubscribed from all
 * email in HubSpot reads as UNSUBSCRIBED here. HubSpot keeps that choice at a
 * second endpoint (statuses/{email}/unsubscribe-all) and does not document
 * whether the status read below reflects it.
 *
 * A dry run by default: it reads and reports, and writes nothing. --apply runs
 * only on production: every stage reads the same HubSpot portal, so on staging
 * it would copy real contacts into staging's SendGrid and Attio. Run it in a
 * shell linked to production's secrets:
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

/** Why the script must not run as called, or undefined when it may. */
export function getStageError(run: {
  apply: boolean;
  /** FILONE_STAGE, which decides whether SendGrid and Attio are used. */
  stage: string | undefined;
  /** The stage whose secrets the sst shell holds. */
  linkedStage: string;
}): string | undefined {
  if (run.stage !== run.linkedStage) {
    return `Set FILONE_STAGE to ${run.linkedStage}, the stage the sst shell is linked to.`;
  }
  if (run.apply && run.stage !== Stage.Production) {
    return '--apply runs only on production.';
  }
  return undefined;
}

/**
 * What to write to SendGrid and Attio for a contact, or undefined for nothing:
 * no choice was made in HubSpot, or Attio holds an opt-in that wins over it.
 */
export function getMarketingMove(
  hubspot: HubSpotMarketingStatus | undefined,
  attio: MarketingConsentTimes,
  now: Date,
): MarketingMove | undefined {
  if (hubspot?.status !== 'SUBSCRIBED' && hubspot?.status !== 'UNSUBSCRIBED') return undefined;

  const attioOptIn = attio.marketingOptInAt ? Date.parse(attio.marketingOptInAt) : 0;
  const attioOptOut = attio.marketingOptOutAt ? Date.parse(attio.marketingOptOutAt) : 0;
  const hubspotChoice = hubspot.timestamp ? Date.parse(hubspot.timestamp) : 0;
  if (Math.max(attioOptIn, attioOptOut) > hubspotChoice) {
    return attioOptOut >= attioOptIn ? { optedIn: false, at: new Date(attioOptOut) } : undefined;
  }

  return {
    optedIn: hubspot.status === 'SUBSCRIBED',
    at: hubspot.timestamp ? new Date(hubspot.timestamp) : now,
  };
}

export interface MigrationReport {
  contacts: number;
  /** False when HubSpot's contact list failed part way, so contacts are missing. */
  listedAll: boolean;
  optedIn: number;
  /** Includes the contacts whose newer opt-out only Attio held. */
  optedOut: number;
  /** Of those moved, how many had no time in HubSpot and were dated at the run. */
  undated: number;
  /** HubSpot held a choice, but Attio holds an opt-in that wins over it. */
  newerChoiceKept: number;
  /** HubSpot held an opt-in, but SendGrid suppresses the address, in the marketing group or globally. */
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
    listedAll: true,
    optedIn: 0,
    optedOut: 0,
    undated: 0,
    newerChoiceKept: 0,
    suppressionKept: 0,
    failed: [],
  };

  try {
    for await (const page of listContactEmails()) {
      // A few at a time: HubSpot and Attio both limit request rates.
      for (let i = 0; i < page.length; i += 5) {
        await Promise.all(
          page.slice(i, i + 5).map((email) => migrateOne(email, { apply, now, retry }, report)),
        );
      }
      // A run over every contact can take hours, and the report comes only at
      // the end: this shows the run is alive, and keeps the counts if it is stopped
      console.log(
        `[migrate-marketing] ${report.contacts} contacts: ${report.optedIn} opted in, ${report.optedOut} opted out, ${report.failed.length} failed`,
      );
    }
  } catch (err) {
    // Only the list read can throw. What was done so far still has to be reported.
    console.error('[migrate-marketing] Listing contacts failed', { error: err });
    report.listedAll = false;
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
    if (move.at === now) report.undated += 1;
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
    const result = await addContactWithRetry(email, retry);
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
  return retryRequest(() => isSuppressedForMarketing(email), retry);
}

/**
 * Add the address to the marketing list, retrying a refused or failed add. The
 * add never throws: it answers with a result, and still does here once the
 * retries are spent. It leaves suppressions alone, unlike `subscribeToMarketing`.
 */
async function addContactWithRetry(
  email: string,
  retry: RetryOptions,
): Promise<MarketingContactResult> {
  let result: MarketingContactResult | undefined;
  try {
    return await retryRequest(async () => {
      result = undefined;
      result = await addMarketingContact({ email });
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
  const { Resource } = await import('sst');
  const apply = process.argv.includes('--apply');
  const stageError = getStageError({
    apply,
    stage: process.env.FILONE_STAGE,
    linkedStage: Resource.App.stage,
  });
  if (stageError) {
    console.error(stageError);
    process.exit(1);
  }
  console.log(apply ? 'Applying HubSpot marketing choices' : 'Dry run: nothing is written');

  const report = await migrateMarketingPreferences({ apply });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.listedAll && report.failed.length === 0 ? 0 : 1);
}
