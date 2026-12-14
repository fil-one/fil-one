import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { FORM_CONSENT_TEXT, MARKETING_OPT_IN_TEXT } from '@filone/shared';
import type { ErrorResponse, FormSource, FormSubmittedResponse } from '@filone/shared';
import type { ListEntryValue } from './attio-client.ts';
import { addPersonNote, assertPerson, createListEntry, isAttioEnabled } from './attio-client.ts';
import { ResponseBuilder } from './response-builder.ts';
import { addMarketingContact } from './sendgrid-marketing.ts';
import { verifyTurnstileToken } from './turnstile.ts';

/**
 * The one method the forms use from a schema. Structural rather than zod's own
 * type: the schemas live in @filone/shared, whose zod is not this package's.
 */
export interface FormSchema<S> {
  safeParse(
    data: unknown,
  ): { success: true; data: S } | { success: false; error: { issues: unknown[] } };
}

/** The fields every website lead form shares (see `websiteFormFields`). */
export interface WebsiteFormSubmission {
  email: string;
  firstName: string;
  lastName: string;
  marketingOptIn: boolean;
  website?: string | undefined;
  turnstileToken: string;
  source: FormSource;
  jobTitle?: string | undefined;
}

/** What one form writes to Attio for a submission. */
export interface FormRecord {
  /** The Attio list slug, created by hand in Attio (sc-1825). */
  list: string;
  /** The list's own attributes, by slug. Empty values are left out. */
  entryValues: Record<string, ListEntryValue | undefined>;
  /** Title of the note on the person, so the team sees which form it was. */
  noteTitle: string;
  /** The person's answers, one line each, written into the note. */
  noteLines: string[];
}

export interface WebsiteFormConfig<S extends WebsiteFormSubmission> {
  /** The prefix every log line of this form uses. */
  logName: string;
  schema: FormSchema<S>;
  /** The action the page's Turnstile widget sets for this form. */
  turnstileAction: string;
  toRecord: (submission: S) => FormRecord;
  /** The follow-up email, for the forms that send one. Must not throw. */
  sendFollowUp?: (submission: S) => Promise<unknown>;
}

/**
 * Handle a filone.com lead form, the way the waitlist does: parse, drop a bot
 * that filled the honeypot, check Turnstile, write the person, an entry on the
 * form's list and a note to Attio, then send the follow-up email and add an
 * opted-in visitor to the marketing list.
 *
 * Every accepted request gets the same answer, a dropped bot included. Only
 * the Attio write can fail the request: once it is saved, a failed email or
 * marketing-list add is logged and the visitor still sees success.
 */
export async function handleWebsiteForm<S extends WebsiteFormSubmission>(
  event: APIGatewayProxyEventV2,
  config: WebsiteFormConfig<S>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const log = `[${config.logName}]`;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(event.body ?? '');
  } catch {
    return errorResponse(400, 'Invalid JSON body.');
  }
  const parsed = config.schema.safeParse(parsedJson);
  if (!parsed.success) {
    return new ResponseBuilder()
      .status(400)
      .body({ message: 'Invalid request body.', issues: parsed.error.issues })
      .build();
  }
  const submission = parsed.data;

  if (submission.website) {
    console.warn(`${log} Honeypot filled, submission dropped`);
    return receivedResponse();
  }

  const check = await verifyTurnstileToken(submission.turnstileToken, config.turnstileAction);
  if (!check.valid) {
    if (check.reason === 'unavailable') {
      return errorResponse(503, "We couldn't check this form right now. Try again in a minute.");
    }
    console.warn(`${log} Turnstile refused the token`, { errorCodes: check.errorCodes });
    return errorResponse(400, 'The spam check failed. Reload the page and try again.');
  }

  try {
    await recordSubmission(submission, config.toRecord(submission), new Date(), log);
  } catch (err) {
    console.error(`${log} Attio write failed`, { error: err });
    return errorResponse(502, "We couldn't send your form. Try again in a minute.");
  }

  const name = fullName(submission);
  await Promise.all([
    config.sendFollowUp?.(submission),
    submission.marketingOptIn ? addMarketingContact({ email: submission.email, name }) : undefined,
  ]);
  return receivedResponse();
}

async function recordSubmission(
  submission: WebsiteFormSubmission,
  record: FormRecord,
  now: Date,
  log: string,
): Promise<void> {
  if (!isAttioEnabled()) {
    console.log(`${log} Stage writes no Attio records`, { stage: process.env.FILONE_STAGE });
    return;
  }

  const { source } = submission;
  const personId = await assertPerson({
    email: submission.email,
    name: fullName(submission),
    attributes: {
      consentAt: now.toISOString(),
      // Only a tick is written: an unticked box on this form must not clear an
      // opt-in the person gave on another one.
      marketingOptInAt: submission.marketingOptIn ? now.toISOString() : undefined,
      jobTitle: submission.jobTitle || undefined,
      landingPage: source.landingPage,
      referrer: source.referrer,
      utmSource: source.utmSource,
      utmMedium: source.utmMedium,
      utmCampaign: source.utmCampaign,
      utmTerm: source.utmTerm,
      utmContent: source.utmContent,
    },
  });

  await createListEntry(record.list, personId, record.entryValues);
  await addPersonNote(
    personId,
    record.noteTitle,
    [
      ...record.noteLines,
      `Sent from: ${source.landingPage}`,
      `Consent given ${now.toISOString()}: "${FORM_CONSENT_TEXT}"`,
      ...(submission.marketingOptIn
        ? [`Opted in ${now.toISOString()}: "${MARKETING_OPT_IN_TEXT}"`]
        : []),
    ].join('\n\n'),
  );
}

/** A note line for an answer, or none when the visitor left it empty. */
export function answer(label: string, value: string | string[] | undefined): string[] {
  const text = Array.isArray(value) ? value.join(', ') : value;
  return text ? [`${label}: ${text}`] : [];
}

export function fullName(submission: { firstName: string; lastName: string }): string {
  return `${submission.firstName} ${submission.lastName}`.trim();
}

function receivedResponse(): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder()
    .status(200)
    .body<FormSubmittedResponse>({ status: 'received' })
    .build();
}

function errorResponse(status: number, message: string): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder().status(status).body<ErrorResponse>({ message }).build();
}
