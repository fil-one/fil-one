import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ErrorResponse, FormSubmittedResponse } from '@filone/shared';
import type { ListEntryValue } from './attio-client.ts';
import { addPersonNote, assertPerson, createListEntry, isAttioEnabled } from './attio-client.ts';
import { ResponseBuilder } from './response-builder.ts';
import type { FormSchema } from './website-form.ts';

/**
 * Parse a console form's body, or the 400 to answer with. The console builds
 * the body, so a refusal is a bug, not something the person can fix.
 */
export function parseConsoleForm<S>(
  body: string | undefined,
  schema: FormSchema<S>,
): { ok: true; data: S } | { ok: false; response: APIGatewayProxyStructuredResultV2 } {
  let json: unknown;
  try {
    json = JSON.parse(body ?? '');
  } catch {
    return { ok: false, response: errorResponse(400, 'Invalid JSON body.') };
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
 * Write a console form to Attio: the person, a new entry on the list and a
 * note. No consent or source fields: the person is a signed-in customer who
 * accepted the terms at sign-up, and did not arrive from a landing page.
 */
export async function recordConsoleForm(params: {
  log: string;
  email: string;
  name: string;
  list: string;
  entryValues: Record<string, ListEntryValue | undefined>;
  noteTitle: string;
  noteLines: string[];
}): Promise<APIGatewayProxyStructuredResultV2> {
  if (!isAttioEnabled()) {
    console.log(`[${params.log}] Stage writes no Attio records`, {
      stage: process.env.FILONE_STAGE,
    });
    return receivedResponse();
  }
  try {
    const personId = await assertPerson({
      email: params.email,
      name: params.name,
      attributes: {},
    });
    await createListEntry(params.list, personId, params.entryValues);
    await addPersonNote(personId, params.noteTitle, params.noteLines.join('\n\n'));
  } catch (err) {
    console.error(`[${params.log}] Attio write failed`, { error: err });
    return errorResponse(502, "We couldn't send your message. Try again in a minute.");
  }
  return receivedResponse();
}

function receivedResponse(): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder()
    .status(200)
    .body<FormSubmittedResponse>({ status: 'received' })
    .build();
}

export function errorResponse(status: number, message: string): APIGatewayProxyStructuredResultV2 {
  return new ResponseBuilder().status(status).body<ErrorResponse>({ message }).build();
}
