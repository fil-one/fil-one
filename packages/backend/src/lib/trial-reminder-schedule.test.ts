import { describe, expect, it } from 'vitest';
import { SubscriptionStatus } from '@filone/shared';
import { dueTrialReminder, type TrialDates } from './trial-reminder-schedule.ts';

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

describe('dueTrialReminder', () => {
  it.each([
    ['welcome', START + HOUR],
    ['setup_help', START + 4 * DAY + HOUR],
    ['halfway', START + 15 * DAY + HOUR],
    ['five_days_left', START + 25 * DAY + HOUR],
  ])('sends %s on its day while the trial runs', (reminder, now) => {
    expect(dueTrialReminder(trialing, none, now)).toBe(reminder);
  });

  it('sends nothing between reminders once each is two days stale', () => {
    expect(dueTrialReminder(trialing, none, START + 2 * DAY + HOUR)).toBeUndefined();
    expect(dueTrialReminder(trialing, none, START + 20 * DAY)).toBeUndefined();
  });

  it('never sends one already recorded', () => {
    expect(
      dueTrialReminder(trialing, new Set(['halfway']), START + 15 * DAY + HOUR),
    ).toBeUndefined();
  });

  it('sends only the later of two fresh reminders', () => {
    const shortTrial: TrialDates = {
      ...trialing,
      trialStartedAt: new Date(TRIAL_ENDS - 16 * DAY).toISOString(),
    };
    // Day 15 of this row and five days before its end fall a day apart.
    expect(dueTrialReminder(shortTrial, none, TRIAL_ENDS - 5 * DAY + HOUR)).toBe('five_days_left');
  });

  it('falls back to 30 days before the end when the start date is missing', () => {
    const { trialStartedAt: _, ...noStart } = trialing;
    expect(dueTrialReminder(noStart, none, START + HOUR)).toBe('welcome');
  });

  it('sends trial_ended once the trial ends, even before Stripe moves the row', () => {
    expect(dueTrialReminder(trialing, none, TRIAL_ENDS + HOUR)).toBe('trial_ended');
    expect(dueTrialReminder(inGrace, none, TRIAL_ENDS + HOUR)).toBe('trial_ended');
  });

  it('sends grace_ending 48 hours before the grace period ends', () => {
    expect(dueTrialReminder(inGrace, none, GRACE_ENDS - 48 * HOUR + HOUR)).toBe('grace_ending');
  });

  it('sends disabled once the enforcer cancels the trial', () => {
    const canceled = {
      ...inGrace,
      subscriptionStatus: SubscriptionStatus.Canceled,
    };
    expect(dueTrialReminder(canceled, none, GRACE_ENDS + 9 * HOUR)).toBe('disabled');
  });

  it('sends nothing to an org that upgraded', () => {
    const active = {
      ...trialing,
      subscriptionStatus: SubscriptionStatus.Active,
    };
    expect(dueTrialReminder(active, none, START + 15 * DAY + HOUR)).toBeUndefined();
  });

  it("does not treat a paid plan's grace period as the trial's", () => {
    const paidGraceEnds = TRIAL_ENDS + 60 * DAY;
    const paidGrace: TrialDates = {
      ...inGrace,
      gracePeriodEndsAt: new Date(paidGraceEnds).toISOString(),
    };
    expect(dueTrialReminder(paidGrace, none, paidGraceEnds - 47 * HOUR)).toBeUndefined();
    const paidCanceled = {
      ...paidGrace,
      subscriptionStatus: SubscriptionStatus.Canceled,
    };
    expect(dueTrialReminder(paidCanceled, none, paidGraceEnds + HOUR)).toBeUndefined();
  });

  it('sends nothing for an unreadable end date', () => {
    expect(dueTrialReminder({ ...trialing, trialEndsAt: 'soon' }, none, START)).toBeUndefined();
  });
});
