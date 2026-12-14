import type {
  FormLanguage,
  PARTNER_TYPES,
  SUPPORT_CATEGORIES,
  TRUST_DOCUMENTS,
} from '@filone/shared';

/**
 * The titles of the Attio select options the forms' values map to. Attio
 * matches a select by its title, so these must match the options created in
 * Attio (sc-1825) exactly; a rename there changes this too.
 */

export const FORM_LANGUAGE_TITLES: Record<FormLanguage, string> = {
  en: 'English',
  es: 'Spanish',
};

export const PARTNER_TYPE_TITLES: Record<(typeof PARTNER_TYPES)[number], string> = {
  channel: 'Channel partner',
  technology: 'Technology partner',
  msp: 'Managed service provider (MSP)',
};

export const TRUST_DOCUMENT_TITLES: Record<(typeof TRUST_DOCUMENTS)[number], string> = {
  dpa: 'Data processing agreement (DPA)',
  baa: 'Business Associate Agreement (BAA)',
};

export const SUPPORT_CATEGORY_TITLES: Record<(typeof SUPPORT_CATEGORIES)[number], string> = {
  PRODUCT_ISSUE: 'Product issue',
  BILLING_ISSUE: 'Billing issue',
  GENERAL_INQUIRY: 'General inquiry',
  FEATURE_REQUEST: 'Feature request',
};
