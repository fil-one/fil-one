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
    collected.push(...page.data);
    if (!page.has_more) return collected;
    const lastId = page.data.at(-1)?.id;
    if (!lastId || seenCursors.has(lastId)) throw new UnreadableStripePage();
    seenCursors.add(lastId);
    startingAfter = lastId;
  }
}
