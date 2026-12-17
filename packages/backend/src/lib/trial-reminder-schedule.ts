import { SubscriptionStatus } from '@filone/shared';
import { TRIAL_DURATION_DAYS, TRIAL_GRACE_DAYS } from '@filone/shared/src/constants.ts';

/**
 * Which trial email an org is owed right now, if any.
 *
 * The reminders are the ones docs.filone.com's Trial page promises, plus the
 * welcome and setup-help emails HubSpot sent. Change a day here and change the
 * Trial page (and its LLM mirrors) with it.
 *
 * Pure: the job hands in the row's dates and the clock, and gets back a name.
 */

export const TRIAL_REMINDERS = [
  'welcome',
  'setup_help',
  'halfway',
  'five_days_left',
  'trial_ended',
  'grace_ending',
  'disabled',
] as const;

export type TrialReminder = (typeof TRIAL_REMINDERS)[number];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long after its due time a reminder may still go out. Long enough to ride
 * out a missed run or two; short enough that the first deploy does not send a
 * welcome to someone three weeks into their trial, or a backlog of every
 * reminder a mid-trial org has already had from HubSpot.
 */
export const REMINDER_FRESH_FOR_MS = 2 * DAY_MS;

/**
 * Slack on the trial-grace test below. A trial's grace is dated from when Stripe
 * ended the subscription, which lands on or just after `trialEndsAt`; a paid
 * org's grace is 30 days and starts at least a billing period later.
 */
const TRIAL_GRACE_SLACK_MS = 2 * DAY_MS;

export interface TrialDates {
  subscriptionStatus: string;
  trialStartedAt?: string | undefined;
  trialEndsAt: string;
  gracePeriodEndsAt?: string | undefined;
}

interface Due {
  reminder: TrialReminder;
  dueAt: number;
}

/**
 * The reminder to send now, or undefined.
 *
 * Only the latest reminder due so far can go out: once a later one is due, an
 * earlier one it overtook (a missed run straddling days 0 and 4, say) is never
 * sent, on this run or the next. A reminder already in `sent`, or due longer ago
 * than `REMINDER_FRESH_FOR_MS`, is not sent either.
 */
export function getDueTrialReminder(
  dates: TrialDates,
  sent: ReadonlySet<string>,
  now: number,
): TrialReminder | undefined {
  const latest = buildSchedule(dates)
    .filter(({ dueAt }) => dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .at(-1);
  if (!latest || sent.has(latest.reminder) || now >= latest.dueAt + REMINDER_FRESH_FOR_MS) {
    return undefined;
  }
  return latest.reminder;
}

/** The reminders this row is eligible for. */
function buildSchedule(dates: TrialDates): Due[] {
  const trialEnds = Date.parse(dates.trialEndsAt);
  if (Number.isNaN(trialEnds)) return [];

  const parsedStart = dates.trialStartedAt ? Date.parse(dates.trialStartedAt) : Number.NaN;
  const trialStart = Number.isNaN(parsedStart)
    ? trialEnds - TRIAL_DURATION_DAYS * DAY_MS
    : parsedStart;
  const graceEnds = getGraceEndsAt(dates, trialEnds);

  switch (dates.subscriptionStatus) {
    case SubscriptionStatus.Trialing:
      // Before the trial ends, the trial-phase emails. After it, a row Stripe
      // has not moved yet is in its grace period in all but name.
      return (
        [
          { reminder: 'welcome', dueAt: trialStart },
          { reminder: 'setup_help', dueAt: trialStart + 4 * DAY_MS },
          // Halfway through the trial as it now stands, so an extended trial is not told it is
          // halfway too early
          { reminder: 'halfway', dueAt: trialStart + (trialEnds - trialStart) / 2 },
          { reminder: 'five_days_left', dueAt: trialEnds - 5 * DAY_MS },
          ...getGraceReminders(trialEnds, graceEnds),
        ] satisfies Due[]
      ).filter(({ reminder, dueAt }) => isGraceReminder(reminder) || dueAt < trialEnds);
    case SubscriptionStatus.GracePeriod:
      return isTrialGrace(trialEnds, graceEnds) ? getGraceReminders(trialEnds, graceEnds) : [];
    case SubscriptionStatus.Canceled:
      // Canceled by the grace-period enforcer once the trial's grace ran out.
      return isTrialGrace(trialEnds, graceEnds) ? [{ reminder: 'disabled', dueAt: graceEnds }] : [];
    default:
      // Active, past due, anything else: an org that upgraded gets nothing more.
      return [];
  }
}

function getGraceReminders(trialEnds: number, graceEnds: number): Due[] {
  const graceEndingDueAt = graceEnds - 48 * HOUR_MS;
  // A trial canceled in its last days has a grace period that ends within 48 hours of the
  // trial: the final notice is then the only one worth sending, and it goes out first.
  if (graceEndingDueAt <= trialEnds) {
    return graceEndingDueAt < graceEnds
      ? [{ reminder: 'grace_ending', dueAt: graceEndingDueAt }]
      : [];
  }
  return [
    { reminder: 'trial_ended', dueAt: trialEnds },
    { reminder: 'grace_ending', dueAt: graceEndingDueAt },
  ];
}

function isGraceReminder(reminder: TrialReminder): boolean {
  return reminder === 'trial_ended' || reminder === 'grace_ending';
}

/** When the row's grace ends: the stored date, or the trial's own 7 days. */
export function getGraceEndsAt(
  dates: TrialDates,
  trialEnds = Date.parse(dates.trialEndsAt),
): number {
  const stored = dates.gracePeriodEndsAt ? Date.parse(dates.gracePeriodEndsAt) : Number.NaN;
  return Number.isNaN(stored) ? trialEnds + TRIAL_GRACE_DAYS * DAY_MS : stored;
}

/**
 * Whether this grace period is the trial's, not a paid plan's. Activating from
 * Billing removes `trialEndsAt` (billing-activation.ts), but a subscription that
 * Stripe moves to active itself only sets fields (`updateBillingRecord` in
 * stripe-event-worker.ts), so that paying org keeps it on its row and must not
 * be told its trial ended when its paid plan is canceled.
 */
function isTrialGrace(trialEnds: number, graceEnds: number): boolean {
  return graceEnds <= trialEnds + TRIAL_GRACE_DAYS * DAY_MS + TRIAL_GRACE_SLACK_MS;
}
