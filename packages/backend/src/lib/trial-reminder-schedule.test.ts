import { describe, expect, it } from 'vitest';
import { SubscriptionStatus } from '@filone/shared';
import { getDueTrialReminder, type TrialDates } from './trial-reminder-schedule.ts';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-01T10:00:00.000Z');
const TRIAL_ENDS = START + 30 * DAY;
const GRACE_ENDS = TRIAL_ENDS + 7 * DAY;

const trialing: TrialDates = {
  subscriptionStatus: SubscriptionStatus.Trialing,
  trialStartedAt: new Date(START).toISOString(),
  trialEndsAt: new Date(TRIAL_ENDS).toISOString(),
};

const inGrace: TrialDates = {
  ...trialing,
  subscriptionStatus: SubscriptionStatus.GracePeriod,
  gracePeriodEndsAt: new Date(GRACE_ENDS).toISOString(),
};

const none = new Set<string>();

function getDueName(...args: Parameters<typeof getDueTrialReminder>) {
  return getDueTrialReminder(...args)?.reminder;
}

/** What the row records after this reminder is sent. */
function getSentKeys(...args: Parameters<typeof getDueTrialReminder>) {
  const due = getDueTrialReminder(...args);
  return new Set(due ? [due.sentKey] : []);
}

describe('getDueTrialReminder', () => {
  it.each([
    ['welcome', START + HOUR],
    ['setup_help', START + 4 * DAY + HOUR],
    ['halfway', START + 15 * DAY + HOUR],
    ['five_days_left', START + 25 * DAY + HOUR],
  ])('sends %s on its day while the trial runs', (reminder, now) => {
    expect(getDueName(trialing, none, now)).toBe(reminder);
  });

  it.each([
    ['the welcome', START + 2 * DAY + HOUR],
    ['halfway', START + 20 * DAY],
  ])('sends nothing once %s is two days stale', (_, now) => {
    expect(getDueName(trialing, none, now)).toBeUndefined();
  });

  it('never sends one already recorded', () => {
    expect(getDueName(trialing, new Set(['halfway']), START + 15 * DAY + HOUR)).toBeUndefined();
  });

  it.each([
    ['five_days_left', trialing, TRIAL_ENDS - 5 * DAY],
    ['grace_ending', inGrace, GRACE_ENDS - 48 * HOUR],
  ])('sends %s for 12 hours after it is due and no longer', (reminder, dates, dueAt) => {
    expect([
      getDueName(dates, none, dueAt + 11 * HOUR),
      getDueName(dates, none, dueAt + 12 * HOUR),
    ]).toStrictEqual([reminder, undefined]);
  });

  describe('a trial extended by 14 days', () => {
    const NEW_END = TRIAL_ENDS + 14 * DAY;
    const extended: TrialDates = { ...trialing, trialEndsAt: new Date(NEW_END).toISOString() };
    const extendedInGrace: TrialDates = {
      ...extended,
      subscriptionStatus: SubscriptionStatus.GracePeriod,
    };
    const canceled: TrialDates = { ...inGrace, subscriptionStatus: SubscriptionStatus.Canceled };
    const extendedCanceled: TrialDates = {
      ...extended,
      subscriptionStatus: SubscriptionStatus.Canceled,
      gracePeriodEndsAt: new Date(NEW_END + 7 * DAY).toISOString(),
    };

    it.each([
      ['five_days_left', trialing, extended, TRIAL_ENDS - 5 * DAY + HOUR],
      ['trial_ended', inGrace, extendedInGrace, TRIAL_ENDS + HOUR],
      ['grace_ending', inGrace, extendedInGrace, GRACE_ENDS - 47 * HOUR],
      ['disabled', canceled, extendedCanceled, GRACE_ENDS + HOUR],
    ])('gets %s again for its new end', (reminder, before, after, now) => {
      const sent = getSentKeys(before, none, now);

      expect(getDueName(after, sent, now + 14 * DAY)).toBe(reminder);
    });
  });

  it('sends no second five_days_left when the webhook drops the milliseconds of the trial end', () => {
    const withMs: TrialDates = { ...trialing, trialEndsAt: '2026-12-31T10:00:00.789Z' };
    const withoutMs: TrialDates = { ...trialing, trialEndsAt: '2026-12-31T10:00:00.000Z' };
    const now = TRIAL_ENDS - 5 * DAY + HOUR;

    expect(getDueName(withoutMs, getSentKeys(withMs, none, now), now)).toBeUndefined();
  });

  describe('two reminders fresh at once', () => {
    // A ten-day trial: halfway falls on day 5, the five-days-left email the same day
    const shortTrial: TrialDates = {
      ...trialing,
      trialStartedAt: new Date(TRIAL_ENDS - 10 * DAY).toISOString(),
    };
    const bothDue = TRIAL_ENDS - 5 * DAY + HOUR;

    it('sends the later one', () => {
      expect(getDueName(shortTrial, none, bothDue)).toBe('five_days_left');
    });

    it('never sends the earlier one on a later run', () => {
      expect(
        getDueName(shortTrial, getSentKeys(shortTrial, none, bothDue), bothDue + HOUR),
      ).toBeUndefined();
    });
  });

  it('sends halfway at the middle of an extended trial', () => {
    const extended: TrialDates = {
      ...trialing,
      trialEndsAt: new Date(START + 44 * DAY).toISOString(),
    };

    expect(getDueName(extended, none, START + 22 * DAY + HOUR)).toBe('halfway');
  });

  it('falls back to 30 days before the end when the start date is missing', () => {
    const { trialStartedAt: _, ...noStart } = trialing;
    expect(getDueName(noStart, none, START + HOUR)).toBe('welcome');
  });

  it('sends trial_ended once the trial ends on a row in its grace period', () => {
    expect(getDueName(inGrace, none, TRIAL_ENDS + HOUR)).toBe('trial_ended');
  });

  it.each([
    ['trial_ended', TRIAL_ENDS + HOUR],
    ['grace_ending', GRACE_ENDS - 48 * HOUR + HOUR],
  ])('sends no %s to a row still trialing after its trial ended', (_, now) => {
    expect(getDueName(trialing, none, now)).toBeUndefined();
  });

  describe('a trial canceled with less than 48 hours of grace left after its end', () => {
    // Canceled on day 24, so its grace ends a day after the trial does
    const lateCancel: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(TRIAL_ENDS + DAY).toISOString(),
    };

    it('sends grace_ending 48 hours before the grace ends', () => {
      expect(getDueName(lateCancel, none, TRIAL_ENDS - DAY + HOUR)).toBe('grace_ending');
    });

    it('sends no trial_ended after it', () => {
      expect(
        getDueName(
          lateCancel,
          getSentKeys(lateCancel, none, TRIAL_ENDS - DAY + HOUR),
          TRIAL_ENDS + HOUR,
        ),
      ).toBeUndefined();
    });
  });

  it('sends grace_ending 48 hours before the grace period ends', () => {
    expect(getDueName(inGrace, none, GRACE_ENDS - 48 * HOUR + HOUR)).toBe('grace_ending');
  });

  it('sends disabled once the enforcer cancels the trial', () => {
    const canceled = {
      ...inGrace,
      subscriptionStatus: SubscriptionStatus.Canceled,
    };
    expect(getDueName(canceled, none, GRACE_ENDS + 9 * HOUR)).toBe('disabled');
  });

  it('sends no second disabled once a failed attempt to subscribe removes the grace end', () => {
    const { gracePeriodEndsAt: _, ...withoutGraceEnd } = inGrace;
    const canceled = { ...withoutGraceEnd, subscriptionStatus: SubscriptionStatus.Canceled };

    expect(getDueName(canceled, none, GRACE_ENDS + HOUR)).toBeUndefined();
  });

  it('sends nothing to an org that upgraded', () => {
    const active = {
      ...trialing,
      subscriptionStatus: SubscriptionStatus.Active,
    };
    expect(getDueName(active, none, START + 15 * DAY + HOUR)).toBeUndefined();
  });

  describe("a paid plan's grace period, on a row that kept its trial end", () => {
    const paidGraceEnds = TRIAL_ENDS + 60 * DAY;
    const paidGrace: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(paidGraceEnds).toISOString(),
    };

    it('gets no grace_ending', () => {
      expect(getDueName(paidGrace, none, paidGraceEnds - 47 * HOUR)).toBeUndefined();
    });

    it('gets no disabled once canceled', () => {
      const paidCanceled = { ...paidGrace, subscriptionStatus: SubscriptionStatus.Canceled };

      expect(getDueName(paidCanceled, none, paidGraceEnds + HOUR)).toBeUndefined();
    });
  });

  it('sends nothing for a grace period that ends a second later than a trial can', () => {
    const dates: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(GRACE_ENDS + 1000).toISOString(),
    };

    expect(getDueName(dates, none, GRACE_ENDS - 47 * HOUR)).toBeUndefined();
  });

  it('sends nothing for a paid plan canceled so early that its grace ends with the trial', () => {
    // Paid and canceled on day 5, so its 30 days end inside the trial's own grace period
    const dates: TrialDates = {
      ...inGrace,
      canceledAt: new Date(START + 5 * DAY).toISOString(),
      gracePeriodEndsAt: new Date(START + 35 * DAY).toISOString(),
    };

    expect(getDueName(dates, none, TRIAL_ENDS + HOUR)).toBeUndefined();
  });

  it('sends grace_ending to a trial canceled early, 48 hours before its own grace ends', () => {
    const dates: TrialDates = {
      ...inGrace,
      canceledAt: new Date(START + 5 * DAY).toISOString(),
      gracePeriodEndsAt: new Date(START + 12 * DAY).toISOString(),
    };

    expect(getDueName(dates, none, START + 10 * DAY + HOUR)).toBe('grace_ending');
  });

  it('still sends grace_ending when the webhook drops the milliseconds of the trial end', () => {
    // Its grace end was set from the trial end before that, so it is 7 days and 789 ms after it
    const dates: TrialDates = {
      ...inGrace,
      trialEndsAt: '2026-12-31T10:00:00.000Z',
      gracePeriodEndsAt: '2027-01-07T10:00:00.789Z',
    };

    expect(getDueName(dates, none, GRACE_ENDS - 47 * HOUR)).toBe('grace_ending');
  });

  it('gives how long the reminder stays worth sending', () => {
    expect(getDueTrialReminder(trialing, none, START + HOUR)).toStrictEqual({
      reminder: 'welcome',
      sentKey: 'welcome',
      freshUntil: new Date(START + 2 * DAY),
    });
  });

  it('sends nothing for an unreadable end date', () => {
    expect(getDueName({ ...trialing, trialEndsAt: 'soon' }, none, START)).toBeUndefined();
  });
});
