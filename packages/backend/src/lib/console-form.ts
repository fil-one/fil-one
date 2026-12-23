import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ErrorResponse, FormSubmittedResponse } from '@filone/shared';
import { Stage } from '@filone/shared';
import type { ListEntryValue } from './attio-client.ts';
import { addPersonNote, assertPerson, createListEntry, isAttioEnabled } from './attio-client.ts';
import { sendMail } from './mailer.ts';
import { ResponseBuilder } from './response-builder.ts';
import type { UserInfo } from './user-context.ts';

/** The inbox told about each submission. filone.com's forms default to it too. */
const TEAM_EMAIL = 'support@filone.com';

interface SchemaMatch<S> {
  success: true;
  data: S;
}

interface SchemaMismatch {
  success: false;
  error: { issues: unknown[] };
}

/** What `parseConsoleForm` needs of a schema: zod's `safeParse`. */
export interface FormSchema<S> {
  safeParse(data: unknown): SchemaMatch<S> | SchemaMismatch;
}

interface AcceptedForm<S> {
  ok: true;
  data: S;
}

interface RefusedForm {
  ok: false;
  /** The 400 to answer with. */
  response: APIGatewayProxyStructuredResultV2;
}

/**
 * Parse a console form's body, or the 400 to answer with. The console builds
 * the body, so a refusal is a bug, not something the person can fix.
 */
export function parseConsoleForm<S>(
  body: string | undefined,
  schema: FormSchema<S>,
): AcceptedForm<S> | RefusedForm {
  let json: unknown;
  try {
    json = JSON.parse(body ?? '');
  } catch {
    return { ok: false, response: buildErrorResponse(400, 'Invalid JSON body.') };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      response: new ResponseBuilder()
        .status(400)
        .body({ message: 'Invalid request body.', issues: parsed.error.issues })
        .build(),
    };
  }
  return { ok: true, data: parsed.data };
}

/**
 * The signed-in person's name, or '' when they have none. A password account
 * that never set a name has its address as one.
 */
export function getSessionName(user: UserInfo): string {
  return user.name && !user.name.includes('@') ? user.name : '';
}

/**
 * The active org's id when the caller is a member of it, or undefined when not.
 *
 * The console form routes skip the membership check, so someone whose
 * membership is what went wrong can still write in. That also lets the org
 * header name any org, so only a member's org is named to the team: otherwise
 * a request could pass as coming from an org its sender is not in.
 */
export function getMemberOrgId(user: UserInfo): string | undefined {
  return user.membership ? user.orgId : undefined;
}

/**
 * Write a console form to Attio (the person, a new entry on the list and a
 * note), then email the team. No consent or source fields: the person is a signed-in customer who
 * accepted the terms at sign-up, and did not arrive from a landing page.
 *
 * Only the person and the entry can fail the request. Once the entry is saved,
 * a failed note or email is logged and the person still sees success, so
 * neither leads to a second entry. An entry Attio saves after its request timed
 * out can still be added twice on a retry, which these lists can live with.
 */
export async function recordConsoleForm(params: {
  log: string;
  email: string;
  name: string;
  list: string;
  entryValues: Record<string, ListEntryValue | undefined>;
  noteTitle: string;
  noteLines: string[];
  /** Where the team's reply to the email goes. */
  replyTo: string;
}): Promise<APIGatewayProxyStructuredResultV2> {
  if (!isAttioEnabled()) {
    console.log(`[${params.log}] Stage writes no Attio records`, {
      stage: process.env.FILONE_STAGE,
    });
    return buildReceivedResponse();
  }
  let personId: string;
  try {
    personId = await assertPerson({ email: params.email, name: params.name, attributes: {} });
    await createListEntry(params.list, personId, params.entryValues);
  } catch (err) {
    console.error(`[${params.log}] Attio write failed`, { error: err });
    return buildErrorResponse(502, "We couldn't send your message. Try again in a minute.");
  }
  await Promise.all([addNote(personId, params), notifyTeam(params)]);
  return buildReceivedResponse();
}

async function addNote(
  personId: string,
  params: { log: string; noteTitle: string; noteLines: string[] },
): Promise<void> {
  try {
    await addPersonNote(personId, params.noteTitle, params.noteLines.join('\n\n'));
  } catch (err) {
    console.error(`[${params.log}] Attio note failed; the list entry is saved`, {
      personId,
      error: err,
    });
  }
}

/**
 * Tell the team someone wrote in, with the answers. A reply goes to the person,
 * so the request can be answered from the inbox. Staging sends to the same
 * inbox, so its subject says it is a test. `sendMail` logs a failed send.
 */
async function notifyTeam(params: {
  log: string;
  email: string;
  name: string;
  noteTitle: string;
  noteLines: string[];
  replyTo: string;
}): Promise<void> {
  // A line break in the name would split the subject, or open a line of its own in the body.
  const name = collapseLines(params.name);
  const testPrefix = process.env.FILONE_STAGE === Stage.Production ? '' : '[Staging test] ';
  await sendMail(
    {
      to: TEAM_EMAIL,
      subject: `${testPrefix}${params.noteTitle} from ${name || params.email}`,
      text: [
        `Reply to this email to answer ${name ? `${name} (${params.replyTo})` : params.replyTo}. The submission is saved in Attio.`,
        `Signed in as: ${params.email}`,
        ...params.noteLines,
      ].join('\n\n'),
      fromName: 'Fil One forms',
      replyTo: params.replyTo,
    },
    { source: params.log, logFields: { noteTitle: params.noteTitle } },
  );
}

/** A note line for an answer, or none when the person left it empty. */
export function formatAnswer(label: string, value: string | string[] | undefined): string[] {
  const text = collapseLines(Array.isArray(value) ? value.join(', ') : (value ?? ''));
  return text ? [`${label}: ${text}`] : [];
}

/** Like `formatAnswer`, but keeps the message's own lines, each after the first quoted. */
export function formatMessage(label: string, value: string | undefined): string[] {
  return value ? [`${label}: ${value.replace(LINE_BREAK, '\n> ')}`] : [];
}

const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/g;

/** Text on a single line, with no control characters. */
function collapseLines(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
}

function buildReceivedResponse(): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder()
    .status(200)
    .body<FormSubmittedResponse>({ status: 'received' })
    .build();
}

export function buildErrorResponse(
  status: number,
  message: string,
): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder().status(status).body<ErrorResponse>({ message }).build();
}
