import validator from 'validator';
import { renderEmailLayout, renderParagraph } from './email-layout.ts';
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

interface FollowUpContent {
  source: string;
  fromName: string;
  subject: string;
  heading: string;
  /** Paragraphs after the greeting, as plain text. */
  paragraphs: string[];
  signOff: string[];
}

function send(params: FollowUp, content: FollowUpContent): Promise<MailResult> {
  const greeting = `Hi ${params.firstName || 'there'},`;
  const lines = [greeting, ...content.paragraphs, ...content.signOff];
  const text = [
    greeting,
    '',
    ...content.paragraphs.flatMap((p) => [p, '']),
    ...content.signOff,
  ].join('\n');
  const html = renderEmailLayout({
    heading: content.heading,
    preheader: content.paragraphs[0] ?? content.subject,
    contentHtml: lines.map((line) => renderParagraph(validator.escape(line))).join('\n'),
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

export function sendTrustRequestEmail(params: FollowUp): Promise<MailResult> {
  return send(params, {
    source: 'trust-request-email',
    fromName: 'Fil One',
    subject: 'Your Fil One document request',
    heading: 'We received your request',
    paragraphs: [
      "Thanks for your interest in Fil One. We've received your request for our security documents and will send them to this email address within a few business days.",
      'If you have questions in the meantime, or need anything else for your review, reply to this email or write to security@fil.one.',
      'You can find our public policies, frameworks and FAQ in the trust center: https://filone.com/trust',
    ],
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
      'Thanks for telling us about your platform.',
      "We've received your details, and our neocloud team will get back to you shortly to discuss adding S3-compatible storage alongside your GPUs.",
      'If you have any questions or anything else to share in the meantime, just reply to this email.',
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
      "Thanks for applying to the Fil One Partner Program. We've received your application and our partnerships team will review it shortly.",
      'In the meantime, you can start exploring the platform at app.filone.com or browse our documentation at docs.filone.com. Reply to this email if you have any questions.',
      "We'll be in touch soon.",
    ],
    signOff: ['— The Fil One Team'],
  });
}
