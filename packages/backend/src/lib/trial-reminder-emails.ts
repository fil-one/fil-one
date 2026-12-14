import validator from 'validator';
import { EMAIL_COLORS, renderEmailLayout, renderParagraph } from './email-layout.ts';
import type { MailMessage } from './mailer.ts';
import type { TrialReminder } from './trial-reminder-schedule.ts';

/**
 * The trial emails, as text and HTML.
 *
 * The copy is HubSpot's "Welcome-Sequence (PROD)" with its facts brought in line
 * with docs.filone.com's Trial page: the days, the $5.99 price, and what happens
 * after the grace period (the account is disabled and an Owner can reactivate;
 * nothing is purged). The sender is a no-reply address, so "reply to this email"
 * became a support ticket.
 */

const DOCS_URL = 'https://docs.filone.com';
const PRICING_URL = 'https://filone.com/pricing';
const WALKTHROUGH_URL = 'https://youtu.be/Xr6goqsyrP4';
const BOOKING_URL = 'https://calendar.app.google/ZJxWj1LWhTDHiyeTA';
const SUPPORT_EMAIL = 'support@filone.com';
const FALLBACK_CONSOLE_URL = 'https://app.filone.com';

const BRAND_600 = '#055eff';

/** A run of text, some of it linked. */
type Inline = string | { text: string; url: string };

type Block =
  | { kind: 'paragraph'; content: Inline[] }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'table'; header: string[]; rows: string[][] };

interface TrialEmail {
  subject: string;
  preheader: string;
  heading: string;
  blocks: Block[];
}

export interface TrialEmailContext {
  /** The console's origin, e.g. https://app.filone.com. */
  consoleUrl: string | undefined;
  /** When the grace period ends, for the emails that name the day. */
  graceEndsAt: Date;
}

export function buildTrialReminderEmail(
  reminder: TrialReminder,
  to: string,
  context: TrialEmailContext,
): MailMessage {
  const email = TEMPLATES[reminder](links(context.consoleUrl), formatDay(context.graceEndsAt));
  return {
    to,
    subject: email.subject,
    text: [...email.blocks.map(blockText), '— The Fil One team'].join('\n\n'),
    html: renderEmailLayout({
      heading: email.heading,
      preheader: email.preheader,
      contentHtml: [...email.blocks.map(blockHtml), renderParagraph('— The Fil One team')].join(
        '\n',
      ),
      footer: "You're receiving this because you started a Fil One trial.",
      consoleUrl: context.consoleUrl,
    }),
    fromName: 'Fil One',
  };
}

interface Links {
  app: string;
  billing: string;
  support: string;
}

function links(consoleUrl: string | undefined): Links {
  const app = consoleOrigin(consoleUrl);
  return { app, billing: `${app}/billing`, support: `${app}/support` };
}

function consoleOrigin(consoleUrl: string | undefined): string {
  if (!consoleUrl) return FALLBACK_CONSOLE_URL;
  try {
    return new URL(consoleUrl).origin;
  } catch {
    return FALLBACK_CONSOLE_URL;
  }
}

/** "December 21", in UTC, the clock the enforcer runs on. */
function formatDay(date: Date): string {
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

const p = (...content: Inline[]): Block => ({ kind: 'paragraph', content });
const button = (label: string, url: string): Block => ({
  kind: 'button',
  label,
  url,
});
const link = (text: string, url: string): Inline => ({ text, url });

const TEMPLATES: Record<TrialReminder, (l: Links, graceEndDay: string) => TrialEmail> = {
  welcome: (l) => ({
    subject: 'Welcome to Fil One, your 30-day trial starts now!',
    preheader: '1 TB included. Connect your S3 tools or upload directly in the app.',
    heading: 'Your 30-day trial is live',
    blocks: [
      p('Hey there,'),
      p(
        'Your 30-day Fil One trial is live! No credit card, no egress fees, and 1 TB of object storage included.',
      ),
      p('Upload in the app. Drag and drop files directly at ', link(hostOf(l.app), l.app), '.'),
      p(
        'Connect your existing S3 tools. Fil One is S3-compatible, so your current SDKs and CLIs work as-is.',
      ),
      button('Upload your first file', l.app),
      p(
        'Two tools to help you: ',
        link('read the quickstart', `${DOCS_URL}/quickstart`),
        ' (~10 min) or ',
        link('watch the 3-min walkthrough', WALKTHROUGH_URL),
        '.',
      ),
      p(
        'Stuck in your first 24 hours? ',
        link('Open a support ticket', l.support),
        ' or ',
        link('book time with our team', BOOKING_URL),
        '.',
      ),
    ],
  }),

  setup_help: (l) => ({
    subject: 'Stuck on setup? Let’s fix that in 15 minutes',
    preheader: 'Most setup issues take one short call to resolve.',
    heading: 'Stuck on setup?',
    blocks: [
      p('Hey there,'),
      p("You're four days into your Fil One trial!"),
      p(
        "If your data's already flowing: nice. Try pointing a second tool or bucket at your endpoint and see how it handles your workload.",
      ),
      p(
        "If you haven't started yet: the most common blocker is endpoint configuration, and it usually takes one 15-minute call to resolve. Grab a slot that suits you.",
      ),
      button('Book a 15-minute setup call', BOOKING_URL),
      p(
        'Prefer self-serve? ',
        link('The docs', DOCS_URL),
        ' cover every step, and ',
        link('support', l.support),
        ' typically responds within a few hours.',
      ),
    ],
  }),

  halfway: (l) => ({
    subject: 'Halfway There: 15 Days to Test $0 Egress',
    preheader: "Two weeks to go. Here's what to test before you decide.",
    heading: '15 days left on your trial',
    blocks: [
      p('Hey there,'),
      p('There are 15 days left on your 30-day trial.'),
      p(
        "If you've been using Fil One, this is the week to test the things that make it different:",
      ),
      p(
        'Download something big. Egress is $0. Compare that with what your current provider would have charged for the same transfer.',
      ),
      p(
        'Run the numbers. Storage is $5.99/TB/month, flat. ',
        link('Our pricing page', PRICING_URL),
        ' has a side-by-side comparison.',
      ),
      p("If you haven't started yet, your 1 TB is still waiting and two weeks is plenty of time."),
      button('Open your dashboard', l.app),
      p(
        'Ready to keep going? ',
        link('Upgrade your plan', l.billing),
        ' any time. Anything blocking you? ',
        link('Open a support ticket', l.support),
        " and we'll sort it out.",
      ),
    ],
  }),

  five_days_left: (l) => ({
    subject: '5 days left: keep your data live',
    preheader: 'Upgrade in ~2 minutes. Your data stays exactly where it is.',
    heading: '5 days left on your trial',
    blocks: [
      p('Hey there,'),
      p("Your Fil One trial ends in 5 days. Here's exactly what happens next:"),
      {
        kind: 'table',
        header: ['Days', 'Status', 'What it means'],
        rows: [
          ['0–30', 'Active trial', 'Full access: upload, download, manage data.'],
          ['31–37', 'Grace period', 'Read-only. Download your data or upgrade. No new uploads.'],
          [
            '38+',
            'Disabled',
            'No access to data, uploads, or API keys. An Owner can still reactivate from Billing.',
          ],
        ],
      },
      p(
        'Upgrading takes about two minutes and nothing moves. Your buckets, keys, and data stay exactly as they are, at $5.99/TB/month with no egress fees.',
      ),
      button('Upgrade your plan', l.billing),
      p(
        'Questions about pricing or what happens to your data? ',
        link('Book a call with our team', BOOKING_URL),
        " and we'll walk you through it.",
      ),
    ],
  }),

  trial_ended: (l, graceEndDay) => ({
    subject: 'Your trial has ended. Your data is read-only for 7 days',
    preheader: 'Nothing has been deleted. Here are your two options.',
    heading: 'Your trial has ended',
    blocks: [
      p('Hey there,'),
      p(
        'Your 30-day Fil One trial has ended. Your data is intact and readable for another 7 days. Nothing has been deleted.',
      ),
      p('You have two options during this grace period:'),
      p(
        'Keep everything as-is. Activate a plan and full access resumes immediately: same buckets, same keys, $5.99/TB/month.',
      ),
      p(
        `Take your data with you. Your account is read-only, so you can download everything before your grace period ends on ${graceEndDay}. No exit fees, ever.`,
      ),
      button('Upgrade your plan', l.billing),
      p(
        'Want to talk it through first? ',
        link('Book a quick call', BOOKING_URL),
        ' or ',
        link('open a support ticket', l.support),
        '.',
      ),
    ],
  }),

  grace_ending: (l, graceEndDay) => ({
    subject: 'Final notice: your Fil One grace period ends in 48 hours',
    preheader: 'Upgrade or download your data before your account is disabled.',
    heading: 'Your grace period ends in 48 hours',
    blocks: [
      p('Hey there,'),
      p(
        `This is our final reminder: your grace period ends on ${graceEndDay}. After that, your Fil One account is disabled, and your data and access keys can't be reached until an Owner reactivates it from Billing.`,
      ),
      p('Two things you can still do today:'),
      button('Upgrade your plan', l.billing),
      p('Activate a plan and everything stays exactly as it is.'),
      button('Download your data', l.app),
      p(
        'Your account is read-only but fully accessible. Need help migrating out? ',
        link('Open a support ticket', l.support),
        " today and we'll prioritize it.",
      ),
      p('Questions? ', link('Our team is available', BOOKING_URL), '.'),
    ],
  }),

  disabled: (l) => ({
    subject: 'Your Fil One account is disabled',
    preheader: 'Nothing has been deleted. An Owner can reactivate from Billing.',
    heading: 'Your account is disabled',
    blocks: [
      p('Hey there,'),
      p(
        "Your trial's grace period has ended, so your Fil One account is now disabled. Your data and access keys can't be reached through the API or the dashboard.",
      ),
      p(
        'Nothing has been deleted. To restore access, an organization Owner opens Billing and clicks Reactivate. Full access returns immediately.',
      ),
      button('Reactivate your account', l.billing),
      p(
        "If you'd rather have your data removed, email ",
        link(SUPPORT_EMAIL, `mailto:${SUPPORT_EMAIL}`),
        '.',
      ),
    ],
  }),
};

function hostOf(url: string): string {
  return new URL(url).host;
}

function blockText(block: Block): string {
  switch (block.kind) {
    case 'paragraph':
      return block.content
        .map((part) =>
          typeof part === 'string'
            ? part
            : part.url.startsWith('mailto:')
              ? part.text
              : `${part.text} (${part.url})`,
        )
        .join('');
    case 'button':
      return `${block.label}: ${block.url}`;
    case 'table':
      return block.rows.map((row) => `${row[0]}  ${row[1]}: ${row[2]}`).join('\n');
  }
}

function blockHtml(block: Block): string {
  const esc = validator.escape;
  switch (block.kind) {
    case 'paragraph':
      return renderParagraph(
        block.content
          .map((part) =>
            typeof part === 'string'
              ? esc(part)
              : `<a href="${esc(part.url)}" style="color:${BRAND_600};text-decoration:none;">${esc(part.text)}</a>`,
          )
          .join(''),
      );
    case 'button':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;">
<tr><td align="center" style="border-radius:6px;background-color:${BRAND_600};">
<a href="${esc(block.url)}" style="display:block;padding:0 16px;font-size:14px;line-height:44px;font-weight:500;color:${EMAIL_COLORS.white};text-decoration:none;border-radius:6px;">${esc(block.label)}</a>
</td></tr>
</table>`;
    case 'table': {
      const cell = (text: string, header: boolean) =>
        `<td style="padding:8px 6px;border-top:1px solid ${EMAIL_COLORS.zinc200};font-size:13px;line-height:18px;vertical-align:top;color:${header ? EMAIL_COLORS.zinc900 : EMAIL_COLORS.zinc600};${header ? 'font-weight:500;' : ''}">${esc(text)}</td>`;
      const row = (cells: string[], header: boolean) =>
        `<tr>${cells.map((c) => cell(c, header)).join('')}</tr>`;
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px;border-collapse:collapse;">
${row(block.header, true)}
${block.rows.map((r) => row(r, false)).join('\n')}
</table>`;
    }
  }
}
