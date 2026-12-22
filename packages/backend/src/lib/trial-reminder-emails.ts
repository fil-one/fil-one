import { formatBytes } from '@filone/shared';
import type { UsageLimits } from '@filone/shared';
import validator from 'validator';
import {
  EMAIL_COLORS,
  renderButton,
  renderEmailLayout,
  renderLink,
  renderParagraph,
} from './email-layout.ts';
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
const BOOKING_URL = 'https://calendar.app.google/ZJxWj1LWhTDHiyeTA';
const SUPPORT_EMAIL = 'support@filone.com';
const FALLBACK_CONSOLE_URL = 'https://app.filone.com';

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
  /** When the trial and its grace period end, for the emails that name the days. */
  trialEndsAt: Date;
  graceEndsAt: Date;
  /** The caps that apply to this account, with any override it was given. */
  trialCaps: UsageLimits;
  /** Whether the recipient started the trial. If not, they get this as an Owner. */
  startedTrial: boolean;
}

export function buildTrialReminderEmail(
  reminder: TrialReminder,
  to: string,
  context: TrialEmailContext,
): MailMessage {
  const email = TEMPLATES[reminder](buildLinks(context.consoleUrl), buildFacts(context));
  return {
    to,
    subject: email.subject,
    text: [...email.blocks.map(renderBlockText), 'The Fil One team'].join('\n\n'),
    html: renderEmailLayout({
      heading: email.heading,
      preheader: email.preheader,
      contentHtml: [...email.blocks.map(renderBlockHtml), renderParagraph('The Fil One team')].join(
        '\n',
      ),
      footer: context.startedTrial
        ? "You're receiving this because you started a Fil One trial."
        : "You're receiving this because you're an Owner of a Fil One organization.",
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

function buildLinks(consoleUrl: string | undefined): Links {
  const app = getConsoleOrigin(consoleUrl);
  return { app, billing: `${app}/billing`, support: `${app}/support` };
}

/** What the copy states about this account, ready to print. */
interface Facts {
  trialEndDay: string;
  graceEndDay: string;
  storageCap: string;
  egressCap: string;
}

function buildFacts({ trialEndsAt, graceEndsAt, trialCaps }: TrialEmailContext): Facts {
  return {
    trialEndDay: formatDay(trialEndsAt),
    graceEndDay: formatDay(graceEndsAt),
    storageCap: formatBytes(trialCaps.storageLimitBytes),
    egressCap: formatBytes(trialCaps.egressLimitBytes),
  };
}

function getConsoleOrigin(consoleUrl: string | undefined): string {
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

const buildParagraph = (...content: Inline[]): Block => ({ kind: 'paragraph', content });
const buildButtonBlock = (label: string, url: string): Block => ({
  kind: 'button',
  label,
  url,
});
const buildInlineLink = (text: string, url: string): Inline => ({ text, url });

const TEMPLATES: Record<TrialReminder, (l: Links, facts: Facts) => TrialEmail> = {
  welcome: (l, { storageCap, egressCap }) => ({
    subject: 'Welcome to Fil One: your 30-day trial has started',
    preheader: `${storageCap} of storage, ${egressCap} of downloads, and no credit card needed.`,
    heading: 'Welcome to Fil One',
    blocks: [
      buildParagraph('Hi there,'),
      buildParagraph(
        `Your 30-day free trial has started. You get ${storageCap} of storage and ${egressCap} of downloads, and you don't need a credit card.`,
      ),
      buildParagraph(
        'You can upload files straight from your dashboard, or connect the tools you already use. Fil One is S3-compatible, so your existing SDKs and command-line tools work with it.',
      ),
      buildButtonBlock('Go to your dashboard', l.app),
      buildParagraph(
        'Not sure where to start? ',
        buildInlineLink('Our documentation', DOCS_URL),
        ' walks you through setup step by step.',
      ),
      buildParagraph(
        'If you get stuck, ',
        buildInlineLink('open a support ticket', l.support),
        ' or ',
        buildInlineLink('book a call with our team', BOOKING_URL),
        '.',
      ),
    ],
  }),

  setup_help: (l) => ({
    subject: "Stuck on setup? Let's fix that in 15 minutes",
    preheader: 'Most setup issues take one short call to resolve.',
    heading: 'Stuck on setup?',
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph("You're four days into your Fil One trial!"),
      buildParagraph(
        "If your data's already flowing: nice. Try pointing a second tool or bucket at your endpoint and see how it handles your workload.",
      ),
      buildParagraph(
        "If you haven't started yet: the most common blocker is endpoint configuration, and it usually takes one 15-minute call to resolve. Grab a slot that suits you.",
      ),
      buildButtonBlock('Book a 15-minute setup call', BOOKING_URL),
      buildParagraph(
        'Prefer self-serve? ',
        buildInlineLink('The docs', DOCS_URL),
        ' cover every step, and ',
        buildInlineLink('support', l.support),
        ' typically responds within 1 business day.',
      ),
    ],
  }),

  halfway: (l, { storageCap, egressCap }) => ({
    subject: 'Halfway through your trial: what to test next',
    preheader: "Here's what to test before you decide.",
    heading: "You're halfway through your trial",
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph("You're halfway through your Fil One trial."),
      buildParagraph(
        "If you've been using Fil One, this is the time to test the things that make it different:",
      ),
      buildParagraph(
        `Download your data. Your trial includes ${egressCap} of downloads, and on a paid plan egress is $0. Compare that with what your current provider charges for the same transfer.`,
      ),
      buildParagraph(
        'Run the numbers. Storage is $5.99/TB/month, flat. ',
        buildInlineLink('Our pricing page', PRICING_URL),
        ' has a side-by-side comparison.',
      ),
      buildParagraph(
        `If you haven't started yet, your ${storageCap} is still waiting and there's plenty of time.`,
      ),
      buildButtonBlock('Open your dashboard', l.app),
      buildParagraph(
        'Ready to keep going? ',
        buildInlineLink('Upgrade your plan', l.billing),
        ' any time. Anything blocking you? ',
        buildInlineLink('Open a support ticket', l.support),
        " and we'll sort it out.",
      ),
    ],
  }),

  five_days_left: (l, { trialEndDay, graceEndDay }) => ({
    subject: '5 days left: keep your data live',
    preheader: 'Upgrade in ~2 minutes. Your data stays exactly where it is.',
    heading: '5 days left on your trial',
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph("Your Fil One trial ends in 5 days. Here's exactly what happens next:"),
      {
        kind: 'table',
        header: ['Dates', 'Status', 'What it means'],
        rows: [
          [`Until ${trialEndDay}`, 'Active trial', 'Full access: upload, download, manage data.'],
          [
            `${trialEndDay} to ${graceEndDay}`,
            'Grace period',
            'Read-only. Download your data or upgrade. No new uploads.',
          ],
          [
            `After ${graceEndDay}`,
            'Disabled',
            'No access to data, uploads, or API keys. An Owner can still reactivate from Billing.',
          ],
        ],
      },
      buildParagraph(
        'Upgrading takes about two minutes and nothing moves. Your buckets, keys, and data stay exactly as they are, at $5.99/TB/month with no egress fees.',
      ),
      buildButtonBlock('Upgrade your plan', l.billing),
      buildParagraph(
        'Questions about pricing or what happens to your data? ',
        buildInlineLink('Book a call with our team', BOOKING_URL),
        " and we'll walk you through it.",
      ),
    ],
  }),

  trial_ended: (l, { graceEndDay }) => ({
    subject: 'Your trial has ended. Your data is still here',
    preheader: 'Nothing has been deleted. Here are your two options.',
    heading: 'Your trial has ended',
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph(
        `Your Fil One trial has ended. Your data is intact, and your grace period runs until ${graceEndDay}. Nothing has been deleted.`,
      ),
      buildParagraph('You have two options during this grace period:'),
      buildParagraph(
        'Keep everything as-is. Activate a plan and full access resumes immediately: same buckets, same keys, $5.99/TB/month.',
      ),
      buildParagraph(
        `Take your data with you. While your account is read-only, you can download your data before your grace period ends on ${graceEndDay}. No exit fees, ever.`,
      ),
      buildButtonBlock('Upgrade your plan', l.billing),
      buildParagraph(
        'Want to talk it through first? ',
        buildInlineLink('Book a quick call', BOOKING_URL),
        ' or ',
        buildInlineLink('open a support ticket', l.support),
        '.',
      ),
    ],
  }),

  grace_ending: (l, { graceEndDay }) => ({
    subject: 'Final notice: your Fil One grace period ends in 48 hours',
    preheader: 'Upgrade or download your data before your account is disabled.',
    heading: 'Your grace period ends in 48 hours',
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph(
        `This is our final reminder: your grace period ends on ${graceEndDay}. After that, your Fil One account is disabled, and your data and access keys can't be reached until an Owner reactivates it from Billing.`,
      ),
      buildParagraph('You have two options today:'),
      buildButtonBlock('Upgrade your plan', l.billing),
      buildParagraph('Activate a plan and everything stays exactly as it is.'),
      buildButtonBlock('Download your data', l.app),
      buildParagraph(
        'While your account is read-only, you can download your data. Need help migrating out? ',
        buildInlineLink('Open a support ticket', l.support),
        " today and we'll prioritize it.",
      ),
      buildParagraph('Questions? ', buildInlineLink('Our team is available', BOOKING_URL), '.'),
    ],
  }),

  disabled: (l) => ({
    subject: 'Your Fil One account is disabled',
    preheader: 'Nothing has been deleted. An Owner can reactivate from Billing.',
    heading: 'Your account is disabled',
    blocks: [
      buildParagraph('Hey there,'),
      buildParagraph(
        "Your trial's grace period has ended, so your Fil One account is now disabled. Your data and access keys can't be reached through the API or the dashboard.",
      ),
      buildParagraph(
        'Nothing has been deleted. To restore access, an organization Owner opens Billing and clicks Reactivate. Full access returns immediately.',
      ),
      buildButtonBlock('Reactivate your account', l.billing),
      buildParagraph(
        "If you'd rather have your data removed, email ",
        buildInlineLink(SUPPORT_EMAIL, `mailto:${SUPPORT_EMAIL}`),
        '.',
      ),
    ],
  }),
};

function renderBlockText(block: Block): string {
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

function renderBlockHtml(block: Block): string {
  const esc = validator.escape;
  switch (block.kind) {
    case 'paragraph':
      return renderParagraph(
        block.content
          .map((part) => (typeof part === 'string' ? esc(part) : renderLink(part.text, part.url)))
          .join(''),
      );
    case 'button':
      return renderButton(block.label, block.url);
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
