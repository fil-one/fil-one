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

describe('getDueTrialReminder', () => {
  it.each([
    ['welcome', START + HOUR],
    ['setup_help', START + 4 * DAY + HOUR],
    ['halfway', START + 15 * DAY + HOUR],
    ['five_days_left', START + 25 * DAY + HOUR],
  ])('sends %s on its day while the trial runs', (reminder, now) => {
    expect(getDueTrialReminder(trialing, none, now)).toBe(reminder);
  });

  it.each([
    ['the welcome', START + 2 * DAY + HOUR],
    ['halfway', START + 20 * DAY],
  ])('sends nothing once %s is two days stale', (_, now) => {
    expect(getDueTrialReminder(trialing, none, now)).toBeUndefined();
  });

  it('never sends one already recorded', () => {
    expect(
      getDueTrialReminder(trialing, new Set(['halfway']), START + 15 * DAY + HOUR),
    ).toBeUndefined();
  });

  describe('two reminders fresh at once', () => {
    // A ten-day trial: halfway falls on day 5, the five-days-left email the same day
    const shortTrial: TrialDates = {
      ...trialing,
      trialStartedAt: new Date(TRIAL_ENDS - 10 * DAY).toISOString(),
    };
    const bothDue = TRIAL_ENDS - 5 * DAY + HOUR;

    it('sends the later one', () => {
      expect(getDueTrialReminder(shortTrial, none, bothDue)).toBe('five_days_left');
    });

    it('never sends the earlier one on a later run', () => {
      expect(
        getDueTrialReminder(shortTrial, new Set(['five_days_left']), bothDue + HOUR),
      ).toBeUndefined();
    });
  });

  it('sends halfway at the middle of an extended trial', () => {
    const extended: TrialDates = {
      ...trialing,
      trialEndsAt: new Date(START + 44 * DAY).toISOString(),
    };

    expect(getDueTrialReminder(extended, none, START + 22 * DAY + HOUR)).toBe('halfway');
  });

  it('falls back to 30 days before the end when the start date is missing', () => {
    const { trialStartedAt: _, ...noStart } = trialing;
    expect(getDueTrialReminder(noStart, none, START + HOUR)).toBe('welcome');
  });

  it.each([
    ['still trialing, before Stripe moves it', trialing],
    ['in its grace period', inGrace],
  ])('sends trial_ended once the trial ends on a row %s', (_, dates) => {
    expect(getDueTrialReminder(dates, none, TRIAL_ENDS + HOUR)).toBe('trial_ended');
  });

  describe('a trial canceled with less than 48 hours of grace left after its end', () => {
    // Canceled on day 24, so its grace ends a day after the trial does
    const lateCancel: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(TRIAL_ENDS + DAY).toISOString(),
    };

    it('sends grace_ending 48 hours before the grace ends', () => {
      expect(getDueTrialReminder(lateCancel, none, TRIAL_ENDS - DAY + HOUR)).toBe('grace_ending');
    });

    it('sends no trial_ended after it', () => {
      expect(
        getDueTrialReminder(lateCancel, new Set(['grace_ending']), TRIAL_ENDS + HOUR),
      ).toBeUndefined();
    });
  });

  it('sends grace_ending 48 hours before the grace period ends', () => {
    expect(getDueTrialReminder(inGrace, none, GRACE_ENDS - 48 * HOUR + HOUR)).toBe('grace_ending');
  });

  it('sends disabled once the enforcer cancels the trial', () => {
    const canceled = {
      ...inGrace,
      subscriptionStatus: SubscriptionStatus.Canceled,
    };
    expect(getDueTrialReminder(canceled, none, GRACE_ENDS + 9 * HOUR)).toBe('disabled');
  });

  it('sends nothing to an org that upgraded', () => {
    const active = {
      ...trialing,
      subscriptionStatus: SubscriptionStatus.Active,
    };
    expect(getDueTrialReminder(active, none, START + 15 * DAY + HOUR)).toBeUndefined();
  });

  describe("a paid plan's grace period, on a row that kept its trial end", () => {
    const paidGraceEnds = TRIAL_ENDS + 60 * DAY;
    const paidGrace: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(paidGraceEnds).toISOString(),
    };

    it('gets no grace_ending', () => {
      expect(getDueTrialReminder(paidGrace, none, paidGraceEnds - 47 * HOUR)).toBeUndefined();
    });

    it('gets no disabled once canceled', () => {
      const paidCanceled = { ...paidGrace, subscriptionStatus: SubscriptionStatus.Canceled };

      expect(getDueTrialReminder(paidCanceled, none, paidGraceEnds + HOUR)).toBeUndefined();
    });
  });

  it('sends nothing for an unreadable end date', () => {
    expect(getDueTrialReminder({ ...trialing, trialEndsAt: 'soon' }, none, START)).toBeUndefined();
  });
});
