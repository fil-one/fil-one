// Stripe list pages for the contract check.
//
// `has_more` has to be a boolean: a string would be truthy and the loop would
// not know when the list ended. A cursor that already ended any earlier page
// stops the check, so a cycle cannot look like a finished list.

/** A page that cannot be read through, so the check must not treat it as complete. */
export class UnreadableStripePage extends Error {
  constructor() {
    super('unreadable stripe page');
    this.name = 'UnreadableStripePage';
  }
}

/**
 * The cursor is the last item's id.
 *
 * A blank or non-string id cannot continue a list, and a cursor already used
 * for an earlier page is a cycle, including when this page says it is the
 * last one. Every page's cursor is remembered. An empty continuation page is
 * not the end of the list, even when it says nothing follows.
 */
function pageCursor(data: { id?: string }[]): string | null | undefined {
  if (data.length === 0) return undefined;
  const lastId = data.at(-1)?.id;
  if (typeof lastId !== 'string' || lastId.trim() === '') return null;
  return lastId;
}

function acceptPage(
  page: { data: { id?: string }[]; has_more: unknown },
  startingAfter: string | undefined,
  seenCursors: ReadonlySet<string>,
): string | undefined {
  if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') {
    throw new UnreadableStripePage();
  }
  if (startingAfter !== undefined && page.data.length === 0) throw new UnreadableStripePage();
  const cursor = pageCursor(page.data);
  if (cursor === null || (cursor !== undefined && seenCursors.has(cursor))) {
    throw new UnreadableStripePage();
  }
  if (page.has_more && cursor === undefined) throw new UnreadableStripePage();
  return cursor;
}

export async function collectStripePages<T extends { id?: string }>(
  listPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more: unknown }>,
): Promise<T[]> {
  const collected: T[] = [];
  const seenCursors = new Set<string>();
  let startingAfter: string | undefined;
  for (;;) {
    const page = await listPage(startingAfter);
    const cursor = acceptPage(page, startingAfter, seenCursors);
    if (cursor !== undefined) seenCursors.add(cursor);
    collected.push(...page.data);
    if (page.has_more === false) return collected;
    startingAfter = cursor;
  }
}
