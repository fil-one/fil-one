import type {
  ConsoleContactSalesRequest,
  ConsoleFormName,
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
  return submitConsoleForm('contact-sales', fields);
}

/** `email` only when the page could not load the account; the API adds it to the note. */
export function submitSupportForm(fields: ConsoleSupportRequest): Promise<FormSubmittedResponse> {
  return submitConsoleForm('support', fields);
}

function submitConsoleForm(form: ConsoleFormName, fields: object): Promise<FormSubmittedResponse> {
  return apiRequest<FormSubmittedResponse>(`/me/forms/${form}`, {
    method: 'POST',
    body: JSON.stringify(fields),
  });
}
