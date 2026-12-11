import validator from 'validator';
import { renderEmailLayout, renderParagraph } from './email-layout.ts';
import { sendMail } from './mailer.ts';
import type { MailResult } from './mailer.ts';

/**
 * Tell someone who joined the client-side encryption beta waitlist that the
 * signup worked. It promises no date and no perks: both are still being
 * decided, and the email cannot be recalled once it says them.
 */
export async function sendEncryptionBetaWaitlistEmail(params: {
  to: string;
  name: string;
}): Promise<MailResult> {
  const subject = "You're on the Fil One client-side encryption beta waitlist";
  const greeting = `Hi ${params.name},`;
  const thanks = 'Thanks for joining the waitlist for client-side encryption on Fil One.';
  const next = "We'll email you when the beta opens and your access is ready.";
  const lines = [greeting, thanks, next];
  const footer = "If you didn't sign up for this, you can ignore this email.";

  const text = [greeting, '', thanks, next, '', footer].join('\n');
  const html = renderEmailLayout({
    heading: "You're on the waitlist",
    preheader: next,
    contentHtml: lines.map((line) => renderParagraph(validator.escape(line))).join('\n'),
    footer,
    consoleUrl: process.env.WEBSITE_URL,
  });

  return sendMail(
    { to: params.to, subject, text, html, fromName: 'Fil One' },
    { source: 'encryption-beta-waitlist-email', logFields: { to: params.to } },
  );
}
