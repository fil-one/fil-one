import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ConsoleFormName } from '@filone/shared';
import { ConsoleContactSalesRequestSchema, ConsoleSupportRequestSchema } from '@filone/shared';
import type { ListEntryValue } from './attio-client.ts';
import type { FormSchema } from './console-form.ts';
import {
  answer,
  errorResponse,
  getMemberOrgId,
  getSessionName,
  parseConsoleForm,
  recordConsoleForm,
} from './console-form.ts';
import { SUPPORT_CATEGORY_TITLES } from './form-options.ts';
import { resolveOrgName } from './org-profile.ts';
import type { UserInfo } from './user-context.ts';

/** What one form writes to Attio for a submission, besides the person. */
interface ConsoleFormRecord {
  /** The list's own attributes, by slug. Undefined and empty values are left out. */
  entryValues: Record<string, ListEntryValue | undefined>;
  /**
   * One line per answer. What the session vouches for goes first and what the
   * person typed after it, so typed text cannot pass as a line the session wrote.
   */
  noteLines: string[];
}

interface ConsoleForm<S extends { email?: string | undefined }> {
  schema: FormSchema<S>;
  /** The Attio list, by slug. filone.com's form of the same name writes to it too. */
  list: string;
  noteTitle: string;
  /** The person's name in Attio, when it is not simply the login's. */
  getPersonName?: (form: S, user: UserInfo) => string;
  buildRecord: (form: S, user: UserInfo) => ConsoleFormRecord | Promise<ConsoleFormRecord>;
}

type SubmitConsoleForm = (
  body: string | undefined,
  user: UserInfo,
) => Promise<APIGatewayProxyStructuredResultV2>;

/**
 * The console's forms, by the name in their path. The person in Attio is always
 * the signed-in one, so a form cannot write to someone else's record: the body
 * carries an address only when the login has none.
 */
export const CONSOLE_FORMS: Record<ConsoleFormName, SubmitConsoleForm> = {
  /** Contact sales from the billing page. Sends no follow-up. */
  'contact-sales': defineConsoleForm('contact-sales', {
    schema: ConsoleContactSalesRequestSchema,
    list: 'contact_sales',
    noteTitle: 'Contact sales (console)',
    // The typed name is who sales should address, so it goes in the note. A
    // login without an address has only the typed contact to go by.
    getPersonName: (form, user) => getSessionName(user) || (user.email ? '' : form.name),
    buildRecord: (form, user) => ({
      entryValues: { message: form.message, source: 'Console', language: 'English' },
      noteLines: [
        ...answer('Fil One organization ID', getMemberOrgId(user)),
        ...answer('Contact name', form.name),
        ...answer('Contact email', form.email),
        ...answer('Company', form.company),
        ...answer('How can we help', form.message),
      ],
    }),
  }),

  /** A support request. Names the active organization only to a member of it. */
  support: defineConsoleForm('support', {
    schema: ConsoleSupportRequestSchema,
    list: 'support',
    noteTitle: 'Support request (console)',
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
          ...answer('Fil One organization', orgName),
          ...answer('Fil One organization ID', orgId),
          ...answer('Categories', categories),
          ...answer('Description', form.message),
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
function defineConsoleForm<S extends { email?: string | undefined }>(
  name: ConsoleFormName,
  form: ConsoleForm<S>,
): SubmitConsoleForm {
  return async (body, user) => {
    const parsed = parseConsoleForm(body, form.schema);
    if (!parsed.ok) return parsed.response;

    const email = user.email ?? parsed.data.email;
    if (!email) return errorResponse(400, 'Enter an email address.');

    return recordConsoleForm({
      log: `console-form ${name}`,
      email,
      name: form.getPersonName?.(parsed.data, user) ?? getSessionName(user),
      list: form.list,
      noteTitle: form.noteTitle,
      ...(await form.buildRecord(parsed.data, user)),
    });
  };
}
