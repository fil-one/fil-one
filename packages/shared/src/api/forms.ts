import { z } from 'zod';

/**
 * Where a filone.com visitor came from, sent with every form so the lead's
 * Attio record says how they found us. The website reads it from the page:
 * the landing page and referrer from the first page of the visit, and the UTM
 * tags from that page's query string.
 */
export const FormSourceSchema = z
  .object({
    landingPage: z.url().max(2048),
    referrer: z.string().max(2048).optional(),
    utmSource: z.string().max(200).optional(),
    utmMedium: z.string().max(200).optional(),
    utmCampaign: z.string().max(200).optional(),
    utmTerm: z.string().max(200).optional(),
    utmContent: z.string().max(200).optional(),
  })
  .strict();

export type FormSource = z.infer<typeof FormSourceSchema>;

/**
 * A signup for the client-side encryption beta waitlist, as filone.com sends
 * it.
 *
 * `website` is the honeypot: a field the page hides from people, so only a bot
 * filling every input sets it. It is accepted here, not refused, so the bot
 * sees the same answer a person does; the handler drops the submission.
 */
export const EncryptionBetaWaitlistRequestSchema = z
  .object({
    email: z.email().max(254),
    name: z.string().trim().min(1).max(200),
    company: z.string().trim().max(200).optional(),
    // Submitting the page is the consent to store and process the form
    // (FORM_CONSENT_TEXT); the literal keeps a request that skipped the page
    // from being stored without it.
    consent: z.literal(true),
    // The optional "other communications" checkbox (MARKETING_OPT_IN_TEXT).
    marketingOptIn: z.boolean(),
    turnstileToken: z.string().min(1).max(2048),
    website: z.string().max(2048).optional(),
    source: FormSourceSchema,
  })
  .strict();

export type EncryptionBetaWaitlistRequest = z.input<typeof EncryptionBetaWaitlistRequestSchema>;

/** A waitlist request after parsing: what the handler works with. */
export type EncryptionBetaWaitlistSubmission = z.output<typeof EncryptionBetaWaitlistRequestSchema>;

/**
 * The same answer for a new signup, a repeat one and a dropped bot, so the
 * endpoint never tells a caller whether an address is already on the list.
 */
export interface EncryptionBetaWaitlistResponse {
  status: 'joined';
}

/**
 * The consent the waitlist page states beside its submit button. Stored with
 * each signup, so the record says what the person agreed to; change it here
 * and on the page together.
 */
export const FORM_CONSENT_TEXT =
  'By clicking submit, you consent to allow Fil One to store and process the information submitted.';

/** The page's optional checkbox; stored with a signup that ticks it. */
export const MARKETING_OPT_IN_TEXT = 'I agree to receive other communications from Fil One.';
