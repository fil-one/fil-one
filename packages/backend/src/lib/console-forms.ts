import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ConsoleFormName } from '@filone/shared';
import { ConsoleContactSalesRequestSchema, ConsoleSupportRequestSchema } from '@filone/shared';
import type { ListEntryValue } from './attio-client.ts';
import type { FormSchema } from './console-form.ts';
import {
  formatAnswer,
  formatMessage,
  buildErrorResponse,
  getMemberOrgId,
  getSessionName,
  parseConsoleForm,
  recordConsoleForm,
} from './console-form.ts';
import { SUPPORT_CATEGORY_TITLES } from './form-options.ts';
import { resolveOrgName } from './org-profile.ts';
import type { AuthenticatedEvent, UserInfo } from './user-context.ts';
import { getUserInfo, getVerifiedEmail } from './user-context.ts';

/** What one form writes to Attio for a submission, besides the person. */
interface ConsoleFormRecord {
  /** The list's own attributes, by slug. Undefined and empty values are left out. */
  entryValues: Record<string, ListEntryValue | undefined>;
  /**
   * One entry per answer, what the session vouches for first and what the person
   * typed after it. Typed text cannot open a line that looks like the session's:
   * `formatAnswer` keeps an answer on one line and `formatMessage` quotes the rest.
   */
  noteLines: string[];
}

interface ConsoleForm<S> {
  schema: FormSchema<S>;
  /** The Attio list, by slug. filone.com's form of the same name writes to it too. */
  list: string;
  /** Title of the note and subject of the team's email, so the team sees which form it was. */
  noteTitle: string;
  /** Where the person asked to be answered, when the form can ask for it. */
  getReplyTo?: (form: S) => string | undefined;
  buildRecord: (form: S, user: UserInfo) => ConsoleFormRecord | Promise<ConsoleFormRecord>;
}

type SubmitConsoleForm = (event: AuthenticatedEvent) => Promise<APIGatewayProxyStructuredResultV2>;

/**
 * The console's forms, by the name in their path. The person in Attio is always
 * the signed-in one, by their verified address, so a form cannot write to
 * someone else's record. A name or address in the body goes only in the note
 * and the team's email.
 */
export const CONSOLE_FORMS: Record<ConsoleFormName, SubmitConsoleForm> = {
  /** Contact sales from the billing page. Sends no follow-up. */
  'contact-sales': defineConsoleForm('contact-sales', {
    schema: ConsoleContactSalesRequestSchema,
    list: 'contact_sales',
    noteTitle: 'Contact sales (console)',
    buildRecord: (form, user) => ({
      entryValues: { message: form.message, source: 'Console', language: 'English' },
      noteLines: [
        ...formatAnswer('Fil One organization ID', getMemberOrgId(user)),
        // Who sales should address, which may differ from the login's name
        ...formatAnswer('Contact name', form.name),
        ...formatAnswer('Company', form.company),
        ...formatMessage('How can we help', form.message),
      ],
    }),
  }),

  /** A support request. Names the active organization only to a member of it. */
  support: defineConsoleForm('support', {
    schema: ConsoleSupportRequestSchema,
    list: 'support',
    noteTitle: 'Support request (console)',
    getReplyTo: (form) => form.email,
    buildRecord: async (form, user) => {
      const orgId = getMemberOrgId(user);
      const orgName = orgId ? await resolveOrgName(orgId) : '';
      const categories = form.categories.map((c) => SUPPORT_CATEGORY_TITLES[c]);
      return {
        entryValues: {
          categories,
          description: form.message,
          source: 'Console',
          language: 'English',
          organization_name: orgName || undefined,
          organization_id: orgId,
        },
        noteLines: [
          ...formatAnswer('Fil One organization', orgName),
          ...formatAnswer('Fil One organization ID', orgId),
          ...formatAnswer('Contact email', form.email),
          ...formatAnswer('Categories', categories),
          ...formatMessage('Description', form.message),
        ],
      };
    },
  }),
};

export function isConsoleFormName(name: string | undefined): name is ConsoleFormName {
  return name !== undefined && Object.hasOwn(CONSOLE_FORMS, name);
}

/**
 * Turn a form's definition into the function that handles its submissions. Each
 * definition is checked against its own schema here, and the result no longer
 * mentions the schema, so forms with different fields fit in one record.
 */
function defineConsoleForm<S>(name: ConsoleFormName, form: ConsoleForm<S>): SubmitConsoleForm {
  return async (event) => {
    // The auth middleware already refuses a login with no verified address.
    // Checked again here because this address picks the Attio record.
    const email = getVerifiedEmail(event);
    if (!email) return buildErrorResponse(403, 'Email verification required');

    const parsed = parseConsoleForm(event.body, form.schema);
    if (!parsed.ok) return parsed.response;
    const user = getUserInfo(event);

    return recordConsoleForm({
      log: `console-form ${name}`,
      email,
      name: getSessionName(user),
      list: form.list,
      noteTitle: form.noteTitle,
      replyTo: form.getReplyTo?.(parsed.data) ?? email,
      ...(await form.buildRecord(parsed.data, user)),
    });
  };
}
