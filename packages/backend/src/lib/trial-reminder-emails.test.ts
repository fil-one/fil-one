import { getTrialCapLimits } from '@filone/shared';
import { describe, expect, it } from 'vitest';
import { buildTrialReminderEmail } from './trial-reminder-emails.ts';
import { TRIAL_REMINDERS, type TrialReminder } from './trial-reminder-schedule.ts';

// Object.keys returns string[]; these are the table's own keys
const REMINDER_NAMES = Object.keys(TRIAL_REMINDERS) as TrialReminder[];

const context = {
  orgName: 'Any Org',
  consoleUrl: 'https://app.filone.com',
  trialEndsAt: new Date('2026-12-31T10:00:00.000Z'),
  graceEndsAt: new Date('2027-01-07T10:00:00.000Z'),
  trialCaps: getTrialCapLimits(),
  startedTrial: true,
};

describe('buildTrialReminderEmail', () => {
  it.each(REMINDER_NAMES)('%s has a subject, text and HTML from Fil One', (reminder) => {
    const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);

    expect(mail).toMatchObject({
      to: 'owner@example.com',
      fromName: 'Fil One',
      subject: expect.stringMatching(/\S/),
      text: expect.stringContaining('The Fil One team'),
      html: expect.stringContaining('<!doctype html>'),
    });
  });

  it.each(REMINDER_NAMES)('%s carries none of the old links or wording', (reminder) => {
    const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    expect(all).not.toMatch(/fil\.one|hubspot|\$4\.99|permanently deleted|reply to this email/i);
  });

  it('marks the trial-phase emails as marketing and the access-loss notices as not', () => {
    const isMarketingByReminder = Object.fromEntries(
      REMINDER_NAMES.map((reminder) => [
        reminder,
        buildTrialReminderEmail(reminder, 'owner@example.com', context).isMarketing,
      ]),
    );

    expect(isMarketingByReminder).toStrictEqual({
      welcome: true,
      setup_help: true,
      halfway: true,
      five_days_left: true,
      trial_ended: false,
      grace_ending: false,
      disabled: false,
    });
  });

  it.each(REMINDER_NAMES)('%s names the organization whose trial it is about', (reminder) => {
    const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);

    expect(mail).toMatchObject({
      text: expect.stringContaining('Organization: Any Org'),
      html: expect.stringContaining('Organization: Any Org'),
    });
  });

  it.each([undefined, ''])(
    'calls the organization what the org switcher does when its name is %j',
    (orgName) => {
      const mail = buildTrialReminderEmail('disabled', 'owner@example.com', {
        ...context,
        orgName,
      });

      expect(mail).toMatchObject({
        text: expect.stringContaining('Organization: Untitled organization'),
        html: expect.stringContaining('Organization: Untitled organization'),
      });
    },
  );

  it('escapes the organization name in the HTML', () => {
    const mail = buildTrialReminderEmail('disabled', 'owner@example.com', {
      ...context,
      orgName: '<b>Any Org</b>',
    });

    expect(mail).toMatchObject({
      html: expect.stringContaining('Organization: &lt;b&gt;Any Org&lt;&#x2F;b&gt;'),
    });
  });

  it('links the console it is given', () => {
    const mail = buildTrialReminderEmail('five_days_left', 'owner@example.com', {
      ...context,
      consoleUrl: 'https://staging.app.filone.com/dashboard',
    });
    expect(mail.text).toContain('https://staging.app.filone.com/billing');
  });

  it('names the day the grace period ends', () => {
    const mail = buildTrialReminderEmail('grace_ending', 'owner@example.com', context);
    expect(mail.text).toContain('January 7');
    expect(mail.html).toContain('January 7');
  });

  it.each([
    [true, 'because you started a Fil One trial.'],
    [false, 'an Owner of a Fil One organization.'],
  ])('gives the reason for receiving it when startedTrial is %s', (startedTrial, reason) => {
    const mail = buildTrialReminderEmail('trial_ended', 'owner@example.com', {
      ...context,
      startedTrial,
    });
    expect(mail.html).toContain(reason);
  });

  it('dates each phase in the five-days-left table', () => {
    const mail = buildTrialReminderEmail('five_days_left', 'owner@example.com', context);
    expect(mail.text).toMatch(
      /Until December 31 {2}Active trial.*\nDecember 31 to January 7 {2}Grace period.*\nAfter January 7 {2}Disabled/,
    );
  });

  it.each(['trial_ended', 'grace_ending'] as const)(
    '%s promises downloads only while the account is read-only',
    (reminder) => {
      const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);
      expect(mail.text).toContain('While your account is read-only, you can download your data');
      expect(`${mail.subject}\n${mail.text}`).not.toMatch(/readable|fully accessible|for now/);
    },
  );

  it('says a disabled account can be reactivated and nothing was deleted', () => {
    const mail = buildTrialReminderEmail('disabled', 'owner@example.com', context);
    expect(mail.text).toContain('Nothing has been deleted');
    expect(mail.text).toContain('Reactivate');
    expect(mail.text).toContain('support@filone.com');
  });

  it('escapes what it puts in the HTML', () => {
    const mail = buildTrialReminderEmail('setup_help', 'owner@example.com', context);
    expect(mail.html).toContain('You&#x27;re four days');
    expect(mail.html).not.toContain("You're four days");
  });
});
