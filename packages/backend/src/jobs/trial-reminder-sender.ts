import { getTrialCapLimits, OrgRole, SubscriptionStatus } from '@filone/shared';
import type { UsageLimits } from '@filone/shared';
import { enqueueMail, type QueuedMail } from '../lib/email-queue.ts';
import { listMembers } from '../lib/org-membership.ts';
import { getOrgProfile, isOrgDeletedOrDeleting } from '../lib/org-profile.ts';
import {
  type ScannedSubscription,
  scanSubscriptions,
  updateSubscription,
} from '../lib/subscription-store.ts';
import { buildTrialReminderEmail } from '../lib/trial-reminder-emails.ts';
import {
  type DueTrialReminder,
  getDueTrialReminder,
  getGraceEndsAt,
  TRIAL_REMINDERS,
  type TrialDates,
  type TrialReminder,
} from '../lib/trial-reminder-schedule.ts';
import { readUserProfile } from '../lib/user-profile.ts';

const JOB = 'trial-reminder-sender';
const LOG = `[${JOB}]`;

/**
 * Queues the trial emails: welcome, setup help, and the reminders the Trial page
 * on docs.filone.com promises. Replaces HubSpot's "Welcome-Sequence (PROD)".
 *
 * Runs hourly. Each run scans the billing rows that started a trial, works out
 * which email each is owed (lib/trial-reminder-schedule.ts), and queues a copy
 * for each recipient; the email worker sends and retries them
 * (lib/email-queue.ts). The trial-phase emails go to the member who started the
 * trial, or to the org's current Owners once that person has left. The notices
 * about losing access go to the Owners, who are the ones who can act on them. An
 * org with no Owner falls back to whoever started the trial.
 *
 * Every reminder is recorded on the row, in `trialRemindersSent`, before it is
 * queued: the conditional write is what keeps two runs, or a retried one, from
 * queuing the same email twice. The messages are built before that, so all that
 * is left between the claim and the queue is the SQS call itself. When SQS takes
 * no copy, the claim is given back so the next run tries again.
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
  trialCaps: UsageLimits;
}

export type ReminderOutcome =
  | 'queued'
  | 'not_due'
  | 'org_deleting'
  | 'no_email'
  | 'claim_refused'
  | 'queue_failed';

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
  const due = getDueTrialReminder(candidate, candidate.sent, now);
  if (!due) return 'not_due';
  const { reminder } = due;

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

  // Read and built before the claim: an error here leaves the reminder for the next run
  const orgName = (await getOrgProfile(candidate.orgId))?.name?.S;
  const mails = recipients.map((recipient) => buildMail(candidate, orgName, due, recipient));

  if (!(await claim(candidate, due))) return 'claim_refused';

  let queued = 0;
  for (const mail of mails) {
    try {
      await enqueueMail(mail);
      queued += 1;
    } catch (error) {
      console.error(`${LOG} Could not queue the email`, { ...mail.context.logFields, error });
    }
  }
  // One queued copy settles the reminder: queuing again would send that person a second one.
  if (queued > 0) return 'queued';

  await release(candidate, due);
  return 'queue_failed';
}

interface Recipient {
  userId: string;
  email: string;
}

function buildMail(
  candidate: Candidate,
  orgName: string | undefined,
  { reminder, freshUntil }: DueTrialReminder,
  recipient: Recipient,
): QueuedMail {
  return {
    message: buildTrialReminderEmail(reminder, recipient.email, {
      orgName,
      consoleUrl: process.env.WEBSITE_URL,
      trialEndsAt: new Date(candidate.trialEndsAt),
      graceEndsAt: new Date(getGraceEndsAt(candidate)),
      trialCaps: candidate.trialCaps,
      startedTrial: recipient.userId === candidate.userId,
    }),
    context: {
      source: JOB,
      logFields: { orgId: candidate.orgId, userId: recipient.userId, reminder },
    },
    notAfter: freshUntil,
  };
}

/** Who this reminder goes to, with an address each, as the job's comment sets out. */
async function getRecipients(candidate: Candidate, reminder: TrialReminder): Promise<Recipient[]> {
  const members = await listMembers(candidate.orgId);
  const ownerIds = members
    .filter((member) => member.role === OrgRole.Owner)
    .map((member) => member.userId);
  const isStarterMember = members.some((member) => member.userId === candidate.userId);
  const goesToOwners = TRIAL_REMINDERS[reminder].audience === 'owners' || !isStarterMember;
  const userIds = goesToOwners && ownerIds.length > 0 ? ownerIds : [candidate.userId];

  const recipients: Recipient[] = [];
  for (const userId of userIds) {
    const profile = await readUserProfile(userId);
    // A failed read, already logged. Stops this org before the claim, so the next run tries
    // again rather than leaving this person out for good.
    if (!profile) throw new Error(`Could not read the profile of ${userId}`);
    if (profile.email) recipients.push({ userId, email: profile.email });
  }
  return recipients;
}

/**
 * Records the reminder on the row, unless it is already there or the billing
 * state it was chosen from has changed since the scan. False in either case,
 * and this run must not queue it: another run claimed it first, or the org has
 * upgraded, reactivated or had its trial extended while earlier orgs were
 * processed. The next run decides again from the row as it now stands.
 */
async function claim(candidate: Candidate, { sentKey }: DueTrialReminder): Promise<boolean> {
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
      ':reminder': { SS: [sentKey] },
      ':name': { S: sentKey },
      ':now': { S: new Date().toISOString() },
      ':status': { S: candidate.subscriptionStatus },
      ':trialEndsAt': { S: candidate.trialEndsAt },
      ...(gracePeriodEndsAt ? { ':graceEndsAt': { S: gracePeriodEndsAt } } : {}),
    },
    guardAgainstScrub: { caller: JOB },
  });
  return result.written;
}

/** Gives a claim back when nothing was queued, so the next run retries it. */
async function release(candidate: Candidate, { sentKey }: DueTrialReminder): Promise<void> {
  await updateSubscription(candidate, {
    UpdateExpression: 'DELETE trialRemindersSent :reminder',
    ExpressionAttributeValues: { ':reminder': { SS: [sentKey] } },
    tolerateMissingRow: true,
  });
}

function toCandidate(
  record: Record<string, unknown>,
  owner: ScannedSubscription,
): Candidate | undefined {
  // Whoever started the trial. `scanSubscriptions` has already warned about a
  // row with none.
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
    canceledAt: typeof record.canceledAt === 'string' ? record.canceledAt : undefined,
    sent: toSet(record.trialRemindersSent),
    trialCaps: getTrialCapLimits({
      trialStorageLimitBytes: toNumber(record.trialStorageLimitBytes),
      trialEgressLimitBytes: toNumber(record.trialEgressLimitBytes),
    }),
  };
}

/** `unmarshall` turns a string set into a `Set`; anything else reads as none sent. */
function toSet(value: unknown): Set<string> {
  if (value instanceof Set) return new Set([...value].filter((v) => typeof v === 'string'));
  return new Set();
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}
