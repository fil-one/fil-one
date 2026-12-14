import type {
  ConsoleContactSalesRequest,
  ConsoleSupportRequest,
  FormSubmittedResponse,
} from '@filone/shared';
import { apiRequest } from './api.js';

/**
 * The console's two forms. Both post to our API, which saves them to Attio;
 * the session says who is writing and from which organization, so the body
 * carries only what the person typed.
 */

export function submitContactSalesForm(
  fields: ConsoleContactSalesRequest,
): Promise<FormSubmittedResponse> {
  return apiRequest<FormSubmittedResponse>('/me/contact-sales', {
    method: 'POST',
    body: JSON.stringify(fields),
  });
}

/** `email` only for an account without one; the API uses the login's otherwise. */
export function submitSupportForm(fields: ConsoleSupportRequest): Promise<FormSubmittedResponse> {
  return apiRequest<FormSubmittedResponse>('/me/support-request', {
    method: 'POST',
    body: JSON.stringify(fields),
  });
}
