import { SubscriptionStatus } from '@filone/shared';
import { sendMail } from '../lib/mailer.ts';
import { isOrgDeletedOrDeleting } from '../lib/org-profile.ts';
import {
  type ScannedSubscription,
  scanSubscriptions,
  updateSubscription,
} from '../lib/subscription-store.ts';
import { buildTrialReminderEmail } from '../lib/trial-reminder-emails.ts';
import {
  dueTrialReminder,
  graceEndsAt,
  type TrialDates,
  type TrialReminder,
} from '../lib/trial-reminder-schedule.ts';
import { readUserProfile } from '../lib/user-profile.ts';

const JOB = 'trial-reminder-sender';
const LOG = `[${JOB}]`;

/**
 * Sends the trial emails: welcome, setup help, and the reminders the Trial page
 * on docs.filone.com promises. Replaces HubSpot's "Welcome-Sequence (PROD)".
 *
 * Runs hourly. Each run scans the billing rows that started a trial, works out
 * which email each is owed (lib/trial-reminder-schedule.ts), and sends it to the
 * member who started the trial.
 *
 * Every send is recorded on the row, in `trialRemindersSent`, before it goes
 * out: the conditional write is what keeps two runs, or a retried one, from
 * sending the same email twice. A send SendGrid refuses gives the claim back so
 * the next run tries again.
 *
 * An org that upgraded is `active` and drops out of the schedule; an org being
 * deleted is skipped here and by the scan.
 */

const SCAN_FILTER = `sk = :sk
  AND attribute_exists(trialEndsAt)
  AND attribute_not_exists(deletedAt)
  AND subscriptionStatus IN (:trialing, :grace, :canceled)`;

interface Candidate extends ScannedSubscription, TrialDates {
  userId: string;
  sent: Set<string>;
}

export type ReminderOutcome =
  | 'sent'
  | 'not_due'
  | 'org_deleting'
  | 'no_email'
  | 'already_claimed'
  | 'stage_sends_no_mail'
  | 'send_failed';

export interface ReminderRunSummary {
  candidates: number;
  outcomes: Partial<Record<ReminderOutcome, number>>;
  failed: number;
}

export async function sendTrialReminders(now = Date.now()): Promise<ReminderRunSummary> {
  const candidates = await scanSubscriptions<Candidate>({
    job: JOB,
    filterExpression: SCAN_FILTER,
    expressionAttributeValues: {
      ':sk': { S: 'SUBSCRIPTION' },
      ':trialing': { S: SubscriptionStatus.Trialing },
      ':grace': { S: SubscriptionStatus.GracePeriod },
      ':canceled': { S: SubscriptionStatus.Canceled },
    },
    select: toCandidate,
  });

  const summary: ReminderRunSummary = {
    candidates: candidates.length,
    outcomes: {},
    failed: 0,
  };

  for (const candidate of candidates) {
    try {
      const outcome = await processCandidate(candidate, now);
      summary.outcomes[outcome] = (summary.outcomes[outcome] ?? 0) + 1;
    } catch (error) {
      summary.failed += 1;
      console.error(`${LOG} Failed to process record`, {
        orgId: candidate.orgId,
        error,
      });
    }
  }

  return summary;
}

export async function handler(): Promise<void> {
  console.log(`${LOG} Starting run`);
  const summary = await sendTrialReminders();
  console.log(`${LOG} Complete`, summary);
}

async function processCandidate(candidate: Candidate, now: number): Promise<ReminderOutcome> {
  const reminder = dueTrialReminder(candidate, candidate.sent, now);
  if (!reminder) return 'not_due';

  if (await isOrgDeletedOrDeleting(candidate.orgId)) return 'org_deleting';

  const email = (await readUserProfile(candidate.userId))?.email;
  if (!email) {
    console.warn(`${LOG} No address on the trial owner's profile, skipping`, {
      orgId: candidate.orgId,
      userId: candidate.userId,
      reminder,
    });
    return 'no_email';
  }

  if (!(await claim(candidate, reminder))) return 'already_claimed';

  const result = await sendMail(
    buildTrialReminderEmail(reminder, email, {
      consoleUrl: process.env.WEBSITE_URL,
      graceEndsAt: new Date(graceEndsAt(candidate)),
    }),
    {
      source: JOB,
      logFields: { orgId: candidate.orgId, userId: candidate.userId, reminder },
    },
  );

  if (result.sent) {
    console.log(`${LOG} Sent`, {
      orgId: candidate.orgId,
      userId: candidate.userId,
      reminder,
    });
    return 'sent';
  }
  // Nothing to retry on a stage that sends no mail; the claim stands so the
  // run does not log the same reminder every hour.
  if (result.reason === 'stage_sends_no_mail') return 'stage_sends_no_mail';

  await release(candidate, reminder);
  return 'send_failed';
}

/**
 * Records the reminder on the row, unless it is already there. False when it
 * is: another run claimed it first, and this one must not send it.
 */
async function claim(candidate: Candidate, reminder: TrialReminder): Promise<boolean> {
  const result = await updateSubscription(candidate, {
    UpdateExpression: 'ADD trialRemindersSent :reminder SET trialReminderSentAt = :now',
    ConditionExpression:
      'attribute_not_exists(trialRemindersSent) OR NOT contains(trialRemindersSent, :name)',
    ExpressionAttributeValues: {
      ':reminder': { SS: [reminder] },
      ':name': { S: reminder },
      ':now': { S: new Date().toISOString() },
    },
    guardAgainstScrub: { caller: JOB },
  });
  return result.written;
}

/** Gives a claim back after a failed send, so the next run retries it. */
async function release(candidate: Candidate, reminder: TrialReminder): Promise<void> {
  await updateSubscription(candidate, {
    UpdateExpression: 'DELETE trialRemindersSent :reminder',
    ExpressionAttributeValues: { ':reminder': { SS: [reminder] } },
    tolerateMissingRow: true,
  });
}

function toCandidate(
  record: Record<string, unknown>,
  owner: ScannedSubscription,
): Candidate | undefined {
  // The trial's owner is who the emails go to; `scanSubscriptions` has already
  // warned about a row with none.
  if (!owner.userId) return undefined;
  if (typeof record.trialEndsAt !== 'string' || typeof record.subscriptionStatus !== 'string') {
    return undefined;
  }

  return {
    ...owner,
    userId: owner.userId,
    subscriptionStatus: record.subscriptionStatus,
    trialEndsAt: record.trialEndsAt,
    trialStartedAt: typeof record.trialStartedAt === 'string' ? record.trialStartedAt : undefined,
    gracePeriodEndsAt:
      typeof record.gracePeriodEndsAt === 'string' ? record.gracePeriodEndsAt : undefined,
    sent: toSet(record.trialRemindersSent),
  };
}

/** `unmarshall` turns a string set into a `Set`; anything else reads as none sent. */
function toSet(value: unknown): Set<string> {
  if (value instanceof Set) return new Set([...value].filter((v) => typeof v === 'string'));
  return new Set();
}
