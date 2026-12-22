import { OrgRole, SubscriptionStatus } from '@filone/shared';
import { sendMail } from '../lib/mailer.ts';
import { listMembers } from '../lib/org-membership.ts';
import { isOrgDeletedOrDeleting } from '../lib/org-profile.ts';
import {
  type ScannedSubscription,
  scanSubscriptions,
  updateSubscription,
} from '../lib/subscription-store.ts';
import { buildTrialReminderEmail } from '../lib/trial-reminder-emails.ts';
import {
  getDueTrialReminder,
  getGraceEndsAt,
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
 * which email each is owed (lib/trial-reminder-schedule.ts), and sends it. The
 * trial-phase emails go to the member who started the trial. The notices about
 * losing access go to the org's current Owners, who are the ones who can act on
 * them, and to the member who started the trial when the org has no Owner.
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
  | 'claim_refused'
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

/** The notices about losing access: an Owner is who can upgrade or reactivate. */
const OWNER_NOTICES: ReadonlySet<TrialReminder> = new Set([
  'trial_ended',
  'grace_ending',
  'disabled',
]);

async function processCandidate(candidate: Candidate, now: number): Promise<ReminderOutcome> {
  const reminder = getDueTrialReminder(candidate, candidate.sent, now);
  if (!reminder) return 'not_due';

  if (await isOrgDeletedOrDeleting(candidate.orgId)) return 'org_deleting';

  const recipients = await getRecipients(candidate, reminder);
  if (recipients.length === 0) {
    console.warn(`${LOG} No address for any recipient, skipping`, {
      orgId: candidate.orgId,
      userId: candidate.userId,
      reminder,
    });
    return 'no_email';
  }

  if (!(await claim(candidate, reminder))) return 'claim_refused';

  const results = [];
  for (const recipient of recipients) {
    const result = await sendMail(
      buildTrialReminderEmail(reminder, recipient.email, {
        consoleUrl: process.env.WEBSITE_URL,
        graceEndsAt: new Date(getGraceEndsAt(candidate)),
      }),
      {
        source: JOB,
        logFields: { orgId: candidate.orgId, userId: recipient.userId, reminder },
      },
    );
    if (result.sent) {
      console.log(`${LOG} Sent`, { orgId: candidate.orgId, userId: recipient.userId, reminder });
    }
    results.push(result);
  }

  // One delivered copy settles the reminder: retrying would send the others a second one.
  if (results.some((result) => result.sent)) return 'sent';
  // Nothing to retry on a stage that sends no mail; the claim stands so the
  // run does not log the same reminder every hour.
  if (results.every((result) => !result.sent && result.reason === 'stage_sends_no_mail')) {
    return 'stage_sends_no_mail';
  }

  await release(candidate, reminder);
  return 'send_failed';
}

/** Who this reminder goes to, with an address each, as `OWNER_NOTICES` sets out. */
async function getRecipients(
  candidate: Candidate,
  reminder: TrialReminder,
): Promise<{ userId: string; email: string }[]> {
  const ownerIds = OWNER_NOTICES.has(reminder)
    ? (await listMembers(candidate.orgId))
        .filter((member) => member.role === OrgRole.Owner)
        .map((member) => member.userId)
    : [];
  const userIds = ownerIds.length > 0 ? ownerIds : [candidate.userId];

  const recipients: { userId: string; email: string }[] = [];
  for (const userId of userIds) {
    const email = (await readUserProfile(userId))?.email;
    if (email) recipients.push({ userId, email });
  }
  return recipients;
}

/**
 * Records the reminder on the row, unless it is already there or the billing
 * state it was chosen from has changed since the scan. False in either case,
 * and this run must not send it: another run claimed it first, or the org has
 * upgraded, reactivated or had its trial extended while earlier orgs were
 * processed. The next run decides again from the row as it now stands.
 */
async function claim(candidate: Candidate, reminder: TrialReminder): Promise<boolean> {
  const { gracePeriodEndsAt } = candidate;
  const result = await updateSubscription(candidate, {
    UpdateExpression: 'ADD trialRemindersSent :reminder SET trialReminderSentAt = :now',
    ConditionExpression: [
      '(attribute_not_exists(trialRemindersSent) OR NOT contains(trialRemindersSent, :name))',
      'subscriptionStatus = :status',
      'trialEndsAt = :trialEndsAt',
      gracePeriodEndsAt
        ? 'gracePeriodEndsAt = :graceEndsAt'
        : 'attribute_not_exists(gracePeriodEndsAt)',
    ].join(' AND '),
    ExpressionAttributeValues: {
      ':reminder': { SS: [reminder] },
      ':name': { S: reminder },
      ':now': { S: new Date().toISOString() },
      ':status': { S: candidate.subscriptionStatus },
      ':trialEndsAt': { S: candidate.trialEndsAt },
      ...(gracePeriodEndsAt ? { ':graceEndsAt': { S: gracePeriodEndsAt } } : {}),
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
