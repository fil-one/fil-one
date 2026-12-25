import { SubscriptionStatus, TRIAL_DURATION_DAYS, TRIAL_GRACE_DAYS } from '@filone/shared';

/**
 * Which trial email an org is owed right now, if any.
 *
 * The reminders are the ones docs.filone.com's Trial page promises, plus the
 * welcome and setup-help emails HubSpot sent. Change a day here and change the
 * Trial page (and its LLM mirrors) with it.
 *
 * Pure: the job hands in the row's dates and the clock, and gets back the
 * reminder, the key to record it under, and when it stops being worth sending.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long after its due time a reminder may still go out. Long enough to ride
 * out a missed run or two; short enough that the first deploy does not send a
 * welcome to someone three weeks into their trial, or a backlog of every
 * reminder a mid-trial org has already had from HubSpot.
 */
const REMINDER_FRESH_FOR_MS = 2 * DAY_MS;

/**
 * The same limit for an email that counts down to a deadline ("5 days left",
 * "ends in 48 hours"), whose wording is wrong once it is much later than that.
 */
const COUNTDOWN_FRESH_FOR_MS = 12 * HOUR_MS;

interface TrialReminderRules {
  /**
   * Who gets it: the member who started the trial, or the org's Owners. The
   * notices about losing access go to Owners, who can upgrade or reactivate.
   */
  audience: 'trial_starter' | 'owners';
  freshForMs: number;
  /**
   * Whether opting out of marketing email stops it. The notices about losing
   * access are transactional, so a marketing opt-out does not.
   */
  isMarketing: boolean;
}

/** Every trial email, with what sets it apart from the others besides its copy. */
export const TRIAL_REMINDERS = {
  welcome: { audience: 'trial_starter', freshForMs: REMINDER_FRESH_FOR_MS, isMarketing: true },
  setup_help: { audience: 'trial_starter', freshForMs: REMINDER_FRESH_FOR_MS, isMarketing: true },
  halfway: { audience: 'trial_starter', freshForMs: REMINDER_FRESH_FOR_MS, isMarketing: true },
  five_days_left: {
    audience: 'trial_starter',
    freshForMs: COUNTDOWN_FRESH_FOR_MS,
    isMarketing: true,
  },
  trial_ended: { audience: 'owners', freshForMs: REMINDER_FRESH_FOR_MS, isMarketing: false },
  grace_ending: { audience: 'owners', freshForMs: COUNTDOWN_FRESH_FOR_MS, isMarketing: false },
  disabled: { audience: 'owners', freshForMs: REMINDER_FRESH_FOR_MS, isMarketing: false },
  // `satisfies` checks each entry while keeping the names, which TrialReminder is made of
} satisfies Record<string, TrialReminderRules>;

export type TrialReminder = keyof typeof TRIAL_REMINDERS;

export interface TrialDates {
  subscriptionStatus: string;
  trialStartedAt?: string | undefined;
  trialEndsAt: string;
  gracePeriodEndsAt?: string | undefined;
  canceledAt?: string | undefined;
}

export interface DueTrialReminder {
  reminder: TrialReminder;
  /** What the row records once this is sent; `sent` holds these. */
  sentKey: string;
  /** When it is too late to send. */
  freshUntil: Date;
}

interface ScheduledReminder {
  reminder: TrialReminder;
  sentKey: string;
  dueAt: number;
}

/**
 * The reminder to send now, or undefined.
 *
 * Only the latest reminder due so far can go out: once a later one is due, an
 * earlier one it overtook (a missed run straddling days 0 and 4, say) is never
 * sent, on this run or the next. A reminder already in `sent`, or due longer ago
 * than it stays fresh for, is not sent either.
 */
export function getDueTrialReminder(
  dates: TrialDates,
  sent: ReadonlySet<string>,
  now: number,
): DueTrialReminder | undefined {
  const latest = buildSchedule(dates)
    .filter(({ dueAt }) => dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt)
    .at(-1);
  if (!latest || sent.has(latest.sentKey)) return undefined;

  const freshUntil = latest.dueAt + TRIAL_REMINDERS[latest.reminder].freshForMs;
  if (now >= freshUntil) return undefined;
  return {
    reminder: latest.reminder,
    sentKey: latest.sentKey,
    freshUntil: new Date(freshUntil),
  };
}

/**
 * The key for a reminder about a deadline: its name and that deadline, so an
 * extended trial gets the reminder again for its new end. Whole seconds, because
 * the row's dates lose their milliseconds when the Stripe webhook rewrites them.
 */
function buildDeadlineKey(reminder: TrialReminder, deadline: number): string {
  return `${reminder}#${Math.floor(deadline / 1000)}`;
}

/** The reminders this row is eligible for. */
function buildSchedule(dates: TrialDates): ScheduledReminder[] {
  const trialEnds = Date.parse(dates.trialEndsAt);
  if (Number.isNaN(trialEnds)) return [];

  const parsedStart = dates.trialStartedAt ? Date.parse(dates.trialStartedAt) : Number.NaN;
  const trialStart = Number.isNaN(parsedStart)
    ? trialEnds - TRIAL_DURATION_DAYS * DAY_MS
    : parsedStart;
  const graceEnds = getGraceEndsAt(dates, trialEnds);

  switch (dates.subscriptionStatus) {
    case SubscriptionStatus.Trialing:
      // Before the trial ends, the trial-phase emails. After it, the row is in
      // its grace period in all but name until the console or the grace-period
      // enforcer moves it: Stripe's own trial runs to the end of the grace.
      return [
        ...getTrialPhaseReminders(trialStart, trialEnds),
        ...getGraceReminders(trialEnds, graceEnds),
      ];
    case SubscriptionStatus.GracePeriod:
      return isTrialGrace(dates, trialEnds, graceEnds)
        ? getGraceReminders(trialEnds, graceEnds)
        : [];
    case SubscriptionStatus.Canceled:
      // Canceled by the grace-period enforcer once the trial's grace ran out. It leaves the
      // grace end on the row; a webhook that writes `canceled` removes it, as when a later
      // attempt to subscribe expires unpaid, and that is not the trial ending again.
      return dates.gracePeriodEndsAt && isTrialGrace(dates, trialEnds, graceEnds)
        ? [
            {
              reminder: 'disabled',
              sentKey: buildDeadlineKey('disabled', graceEnds),
              dueAt: graceEnds,
            },
          ]
        : [];
    default:
      // Active, past due, anything else: an org that upgraded gets nothing more.
      return [];
  }
}

/** The emails for a running trial, less any that a short trial ends before. */
function getTrialPhaseReminders(trialStart: number, trialEnds: number): ScheduledReminder[] {
  const reminders: ScheduledReminder[] = [
    { reminder: 'welcome', sentKey: 'welcome', dueAt: trialStart },
    { reminder: 'setup_help', sentKey: 'setup_help', dueAt: trialStart + 4 * DAY_MS },
    // Halfway through the trial as it now stands, so an extended trial is not told it is
    // halfway too early
    { reminder: 'halfway', sentKey: 'halfway', dueAt: trialStart + (trialEnds - trialStart) / 2 },
    {
      reminder: 'five_days_left',
      sentKey: buildDeadlineKey('five_days_left', trialEnds),
      dueAt: trialEnds - 5 * DAY_MS,
    },
  ];
  return reminders.filter(({ dueAt }) => dueAt < trialEnds);
}

function getGraceReminders(trialEnds: number, graceEnds: number): ScheduledReminder[] {
  const graceEnding: ScheduledReminder = {
    reminder: 'grace_ending',
    sentKey: buildDeadlineKey('grace_ending', graceEnds),
    dueAt: graceEnds - 48 * HOUR_MS,
  };
  // A trial canceled early has a grace period that ends before the trial would have, or
  // within 48 hours after: the final notice is then the only one worth sending.
  if (graceEnding.dueAt <= trialEnds) return [graceEnding];
  return [
    {
      reminder: 'trial_ended',
      sentKey: buildDeadlineKey('trial_ended', trialEnds),
      dueAt: trialEnds,
    },
    graceEnding,
  ];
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
 *
 * A trial's grace ends 7 days after the trial or 7 days after the cancel,
 * whichever is first (`getGraceWindow` in stripe-event-worker.ts); a paid plan's
 * lasts 30 days from the cancel. Compared in whole seconds, because the webhook
 * drops the milliseconds of `trialEndsAt` and the grace end may have been set
 * before it did.
 */
function isTrialGrace(dates: TrialDates, trialEnds: number, graceEnds: number): boolean {
  const canceledAt = dates.canceledAt ? Date.parse(dates.canceledAt) : Number.NaN;
  const graceStart = Number.isNaN(canceledAt) ? trialEnds : Math.min(trialEnds, canceledAt);
  const latestTrialGraceEnd = graceStart + TRIAL_GRACE_DAYS * DAY_MS;
  return Math.floor(graceEnds / 1000) <= Math.floor(latestTrialGraceEnd / 1000);
}
