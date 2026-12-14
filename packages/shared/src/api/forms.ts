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

// ── Website forms ────────────────────────────────────────────────────

/**
 * The fields every filone.com lead form sends besides its own answers: the
 * consent, the optional opt-in, the spam checks and where the visitor came
 * from. They mean what they mean on the waitlist (see
 * {@link EncryptionBetaWaitlistRequestSchema}).
 */
const websiteFormFields = {
  email: z.email().max(254),
  firstName: z.string().trim().min(1).max(100),
  // Optional on some pages (Support), so an empty one is accepted.
  lastName: z.string().trim().max(100),
  consent: z.literal(true),
  marketingOptIn: z.boolean(),
  turnstileToken: z.string().min(1).max(2048),
  website: z.string().max(2048).optional(),
  source: FormSourceSchema,
};

const optionalText = (max: number) => z.string().trim().max(max).optional();

/** The language of the page a form was sent from. */
export const FormLanguageSchema = z.enum(['en', 'es']);
export type FormLanguage = z.infer<typeof FormLanguageSchema>;

/** The "How much data are you looking to store?" options on Contact sales. */
export const DATA_TO_STORE_OPTIONS = [
  '0-1 TB',
  '1-10 TB',
  '10-100 TB',
  '100-500 TB',
  '500-1,000 TB',
  '1+ PB',
] as const;

export const ContactSalesRequestSchema = z
  .object({
    ...websiteFormFields,
    company: z.string().trim().min(1).max(200),
    dataToStore: z.enum(DATA_TO_STORE_OPTIONS),
    language: FormLanguageSchema,
  })
  .strict();
export type ContactSalesRequest = z.input<typeof ContactSalesRequestSchema>;
export type ContactSalesSubmission = z.output<typeof ContactSalesRequestSchema>;

export const PARTNER_TYPES = ['channel', 'technology', 'msp'] as const;
export const COMPANY_SIZES = [
  '1-10 employees',
  '11-50 employees',
  '51-200 employees',
  '201-1,000 employees',
  '1,000+ employees',
] as const;

export const PartnerApplyRequestSchema = z
  .object({
    ...websiteFormFields,
    company: z.string().trim().min(1).max(200),
    // Both optional on the page, so they may arrive empty.
    jobTitle: optionalText(200),
    companyWebsite: optionalText(2048),
    partnerType: z.enum(PARTNER_TYPES),
    companySize: z.enum(COMPANY_SIZES).optional(),
    about: optionalText(5000),
  })
  .strict();
export type PartnerApplyRequest = z.input<typeof PartnerApplyRequestSchema>;
export type PartnerApplySubmission = z.output<typeof PartnerApplyRequestSchema>;

export const GPU_FLEET_SIZES = ['Under 500 GPUs', '500 to 5,000 GPUs', 'Over 5,000 GPUs'] as const;
export const START_TIMELINES = ['Now', 'This quarter', 'Just exploring'] as const;

export const HostApplyRequestSchema = z
  .object({
    ...websiteFormFields,
    company: z.string().trim().min(1).max(200),
    jobTitle: optionalText(200),
    gpuLocations: optionalText(1000),
    gpuFleetSize: z.enum(GPU_FLEET_SIZES).optional(),
    startTimeline: z.enum(START_TIMELINES).optional(),
    aboutPlatform: optionalText(5000),
  })
  .strict();
export type HostApplyRequest = z.input<typeof HostApplyRequestSchema>;
export type HostApplySubmission = z.output<typeof HostApplyRequestSchema>;

export const TRUST_DOCUMENTS = ['dpa', 'baa'] as const;

export const TrustRequestRequestSchema = z
  .object({
    ...websiteFormFields,
    company: z.string().trim().min(1).max(200),
    documents: z.array(z.enum(TRUST_DOCUMENTS)).min(1).max(TRUST_DOCUMENTS.length),
    note: optionalText(5000),
  })
  .strict();
export type TrustRequestRequest = z.input<typeof TrustRequestRequestSchema>;
export type TrustRequestSubmission = z.output<typeof TrustRequestRequestSchema>;

export const SUPPORT_CATEGORIES = [
  'PRODUCT_ISSUE',
  'BILLING_ISSUE',
  'GENERAL_INQUIRY',
  'FEATURE_REQUEST',
] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const SupportRequestSchema = z
  .object({
    ...websiteFormFields,
    company: optionalText(200),
    categories: z.array(z.enum(SUPPORT_CATEGORIES)).min(1).max(SUPPORT_CATEGORIES.length),
    description: z.string().trim().min(1).max(10000),
    language: FormLanguageSchema,
  })
  .strict();
export type SupportRequest = z.input<typeof SupportRequestSchema>;
export type SupportSubmission = z.output<typeof SupportRequestSchema>;

/**
 * The same answer for every accepted form, a dropped bot included, so a form
 * never tells a caller anything about who has written in before.
 */
export interface FormSubmittedResponse {
  status: 'received';
}

// ── Console forms ────────────────────────────────────────────────────

/**
 * Contact sales from the console's billing page. The caller is signed in, so
 * there is no spam check; the name and address are the ones they typed, which
 * may differ from their login.
 */
export const ConsoleContactSalesRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    company: z.string().trim().min(1).max(200),
    email: z.email().max(254),
    message: optionalText(5000),
  })
  .strict();
export type ConsoleContactSalesRequest = z.input<typeof ConsoleContactSalesRequestSchema>;

/**
 * A support request from the console. The organization comes from the
 * session, not the body. `email` is sent only when the login has no address.
 */
export const ConsoleSupportRequestSchema = z
  .object({
    email: z.email().max(254).optional(),
    categories: z.array(z.enum(SUPPORT_CATEGORIES)).min(1).max(SUPPORT_CATEGORIES.length),
    message: z.string().trim().min(1).max(10000),
  })
  .strict();
export type ConsoleSupportRequest = z.input<typeof ConsoleSupportRequestSchema>;
