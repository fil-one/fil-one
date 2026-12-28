import type { SupportCategory } from '@filone/shared';

/**
 * The titles of the Attio select options the console forms' values map to.
 * Attio matches a select by its title, so these must match the options created
 * in Attio (sc-1825) exactly; a rename there changes this too.
 */
export const SUPPORT_CATEGORY_TITLES: Record<SupportCategory, string> = {
  PRODUCT_ISSUE: 'Product issue',
  BILLING_ISSUE: 'Billing issue',
  GENERAL_INQUIRY: 'General inquiry',
  FEATURE_REQUEST: 'Feature request',
};
