import validator from 'validator';
import { renderButton, renderEmailLayout, renderLink, renderParagraph } from './email-layout.ts';
import { sendMail } from './mailer.ts';
import type { MailResult } from './mailer.ts';

/**
 * The follow-up emails the website forms send, worded as the HubSpot emails
 * they replace (copied in sc-1276). Only Trust request, Partner apply and Host
 * apply send one; Contact sales and Support never did.
 */

/**
 * Where replies to a follow-up go. HubSpot's Trust request and Partner apply
 * emails used this address; Host apply used a HubSpot inbox that goes away
 * with HubSpot, so it uses this one too.
 */
export const FORM_REPLY_TO = 'support@fil.one';

interface FollowUp {
  to: string;
  firstName: string;
}

/** A run of text, some of it linked. */
type Inline = string | { text: string; url: string };

const link = (text: string, url: string): Inline => ({ text, url });

const TRUST_CENTER_URL = 'https://filone.com/trust';
const CONSOLE_URL = 'https://app.filone.com';
const DOCS_URL = 'https://docs.filone.com';

interface FollowUpContent {
  source: string;
  fromName: string;
  subject: string;
  heading: string;
  /** Paragraphs after the greeting. */
  paragraphs: Inline[][];
  /** The one thing the email points at, below the paragraphs. */
  button?: { label: string; url: string };
  signOff: string[];
}

function send(params: FollowUp, content: FollowUpContent): Promise<MailResult> {
  const greeting = `Hi ${params.firstName || 'there'},`;
  const text = [
    greeting,
    '',
    ...content.paragraphs.flatMap((p) => [inlineText(p), '']),
    ...(content.button ? [`${content.button.label}: ${content.button.url}`, ''] : []),
    ...content.signOff,
  ].join('\n');
  const html = renderEmailLayout({
    heading: content.heading,
    preheader: inlineText(content.paragraphs[0] ?? [content.subject]),
    contentHtml: [
      renderParagraph(validator.escape(greeting)),
      ...content.paragraphs.map((p) => renderParagraph(inlineHtml(p))),
      ...(content.button ? [renderButton(content.button.label, content.button.url)] : []),
      ...content.signOff.map((line) => renderParagraph(validator.escape(line))),
    ].join('\n'),
    consoleUrl: process.env.WEBSITE_URL,
  });
  return sendMail(
    {
      to: params.to,
      subject: content.subject,
      text,
      html,
      fromName: content.fromName,
      replyTo: FORM_REPLY_TO,
    },
    { source: content.source, logFields: { to: params.to } },
  );
}

/** Plain text: a link reads as its text, then its address unless that is the text. */
function inlineText(parts: Inline[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      const address = part.url.replace(/^mailto:/, '');
      return address === part.text ? part.text : `${part.text} (${address})`;
    })
    .join('');
}

function inlineHtml(parts: Inline[]): string {
  return parts
    .map((part) =>
      typeof part === 'string' ? validator.escape(part) : renderLink(part.text, part.url),
    )
    .join('');
}

export function sendTrustRequestEmail(params: FollowUp): Promise<MailResult> {
  return send(params, {
    source: 'trust-request-email',
    fromName: 'Fil One',
    subject: 'Your Fil One document request',
    heading: 'We received your request',
    paragraphs: [
      [
        "Thanks for your interest in Fil One. We've received your request for our security documents and will send them to this email address within a few business days.",
      ],
      [
        'If you have questions in the meantime, or need anything else for your review, reply to this email or write to ',
        link('security@fil.one', 'mailto:security@fil.one'),
        '.',
      ],
      ['You can find our public policies, frameworks and FAQ in the trust center.'],
    ],
    button: { label: 'Visit the trust center', url: TRUST_CENTER_URL },
    signOff: ['Best,', 'The Fil One team'],
  });
}

export function sendHostApplyEmail(params: FollowUp): Promise<MailResult> {
  return send(params, {
    source: 'host-apply-email',
    fromName: 'Fil One team',
    subject: 'Thanks for reaching out to Fil One',
    heading: 'Thanks for reaching out',
    paragraphs: [
      ['Thanks for telling us about your platform.'],
      [
        "We've received your details, and our neocloud team will get back to you shortly to discuss adding S3-compatible storage alongside your GPUs.",
      ],
      [
        'If you have any questions or anything else to share in the meantime, just reply to this email.',
      ],
    ],
    signOff: ['Best,', '— The Fil One team'],
  });
}

export function sendPartnerApplyEmail(params: FollowUp): Promise<MailResult> {
  return send(params, {
    source: 'partner-apply-email',
    fromName: 'Fil One Partner Program',
    subject: 'Thanks for applying to the Fil One Partner Program',
    heading: 'Thanks for applying',
    paragraphs: [
      [
        "Thanks for applying to the Fil One Partner Program. We've received your application and our partnerships team will review it shortly.",
      ],
      [
        'In the meantime, you can start exploring the platform or browse ',
        link('our documentation', DOCS_URL),
        '. Reply to this email if you have any questions.',
      ],
      ["We'll be in touch soon."],
    ],
    button: { label: 'Explore Fil One', url: CONSOLE_URL },
    signOff: ['— The Fil One Team'],
  });
}
