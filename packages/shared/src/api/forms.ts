import { z } from 'zod';

/**
 * The console's two forms, Contact sales and Support. filone.com's forms are
 * served by the website's own functions (fil-one/website, api/forms/).
 */

/** Each form's name in its path, /api/me/forms/<name>. */
export const CONSOLE_FORM_NAMES = ['contact-sales', 'support'] as const;
export type ConsoleFormName = (typeof CONSOLE_FORM_NAMES)[number];

export const SUPPORT_CATEGORIES = [
  'PRODUCT_ISSUE',
  'BILLING_ISSUE',
  'GENERAL_INQUIRY',
  'FEATURE_REQUEST',
] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

/** The longest name or company Contact sales accepts. */
export const CONTACT_FIELD_MAX_LENGTH = 200;

/**
 * Contact sales from the console's billing page. The caller is signed in, so
 * there is no spam check. The name is the one they typed, which may differ from
 * their login: the person in Attio is the login, and the typed name is kept in
 * the note. The company may be left empty, as HubSpot allowed.
 */
export const ConsoleContactSalesRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(CONTACT_FIELD_MAX_LENGTH),
    company: z.string().trim().max(CONTACT_FIELD_MAX_LENGTH).optional(),
    message: z.string().trim().max(5000).optional(),
  })
  .strict();
export type ConsoleContactSalesRequest = z.input<typeof ConsoleContactSalesRequestSchema>;

/**
 * A support request from the console. The organization comes from the
 * session, not the body. `email` is where to reply, asked for only when the
 * page could not load the account; it is kept in the note.
 */
export const ConsoleSupportRequestSchema = z
  .object({
    email: z.email().max(254).optional(),
    categories: z.array(z.enum(SUPPORT_CATEGORIES)).min(1).max(SUPPORT_CATEGORIES.length),
    message: z.string().trim().min(1).max(10000),
  })
  .strict();
export type ConsoleSupportRequest = z.input<typeof ConsoleSupportRequestSchema>;

/** The answer to an accepted form. */
export interface FormSubmittedResponse {
  status: 'received';
}
