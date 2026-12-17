import { describe, expect, it } from 'vitest';
import { buildTrialReminderEmail } from './trial-reminder-emails.ts';
import { TRIAL_REMINDERS } from './trial-reminder-schedule.ts';

const context = {
  consoleUrl: 'https://app.filone.com',
  graceEndsAt: new Date('2027-01-07T10:00:00.000Z'),
};

describe('buildTrialReminderEmail', () => {
  it.each(TRIAL_REMINDERS)('%s has a subject, text and HTML from Fil One', (reminder) => {
    const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);

    expect(mail).toMatchObject({
      to: 'owner@example.com',
      fromName: 'Fil One',
      subject: expect.stringMatching(/\S/),
      text: expect.stringContaining('The Fil One team'),
      html: expect.stringContaining('<!doctype html>'),
    });
  });

  it.each(TRIAL_REMINDERS)('%s carries none of the old links or wording', (reminder) => {
    const mail = buildTrialReminderEmail(reminder, 'owner@example.com', context);
    const all = `${mail.subject}\n${mail.text}\n${mail.html}`;
    expect(all).not.toMatch(/fil\.one|hubspot|\$4\.99|permanently deleted|reply to this email/i);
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
