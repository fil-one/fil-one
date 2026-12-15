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
 * last one. An empty last page has no cursor and is the end of the list.
 */
function pageCursor(data: { id?: string }[]): string | null | undefined {
  if (data.length === 0) return undefined;
  const lastId = data.at(-1)?.id;
  if (typeof lastId !== 'string' || lastId.trim() === '') return null;
  return lastId;
}

export async function collectStripePages<T extends { id?: string }>(
  listPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more: unknown }>,
): Promise<T[]> {
  const collected: T[] = [];
  const seenCursors = new Set<string>();
  let startingAfter: string | undefined;
  for (;;) {
    const page = await listPage(startingAfter);
    if (!Array.isArray(page.data)) throw new UnreadableStripePage();
    if (typeof page.has_more !== 'boolean') throw new UnreadableStripePage();
    const cursor = pageCursor(page.data);
    if (cursor === null) throw new UnreadableStripePage();
    if (cursor !== undefined && seenCursors.has(cursor)) throw new UnreadableStripePage();
    collected.push(...page.data);
    if (!page.has_more) return collected;
    if (cursor === undefined) throw new UnreadableStripePage();
    seenCursors.add(cursor);
    startingAfter = cursor;
  }
}
