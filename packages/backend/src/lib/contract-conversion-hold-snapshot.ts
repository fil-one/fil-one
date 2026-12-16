import type { StoredInvoice } from './contract-conversion-record.ts';

/** The invoice retrieved after auto_advance was set false. */
export interface HoldReadBack {
  invoiceId: string;
  status: string | null;
  autoAdvance: boolean;
  amountCents: string;
  currency: string;
  dueDate: string | null;
  snapshotDigest: string;
  /** When this read was taken. Older snapshots may omit it. */
  readAt?: string;
  lines: {
    description: string;
    amountCents: string;
    priceId: string | null;
    itemId: string | null;
    periodStart: number | null;
    periodEnd: number | null;
  }[];
}

export function sameHoldEvidence(
  stored: {
    invoiceHeld?: boolean;
    firstInvoice?: StoredInvoice;
    holdSnapshot?: HoldReadBack;
  },
  invoice: StoredInvoice,
  snapshot: HoldReadBack,
): boolean {
  const held = stored.firstInvoice;
  const recorded = stored.holdSnapshot;
  if (stored.invoiceHeld !== true || held?.waitingForRelease !== true || !recorded) return false;
  // The hold was of a draft. A later release can read the same invoice after it was finalized.
  if (recorded.status !== undefined && recorded.status !== null && recorded.status !== 'draft') {
    return false;
  }
  if (!recorded.snapshotDigest || recorded.snapshotDigest !== snapshot.snapshotDigest) return false;
  if (!sameLines(recorded.lines, snapshot.lines)) return false;
  return (
    snapshotAgrees(recorded, invoice) &&
    snapshotAgrees(snapshot, invoice) &&
    snapshotAgrees(recorded, held)
  );
}

function sameLines(recorded: HoldReadBack['lines'], fresh: HoldReadBack['lines']): boolean {
  if (recorded.length !== fresh.length) return false;
  const identity = (line: HoldReadBack['lines'][number]) =>
    [
      line.description,
      line.amountCents,
      line.priceId ?? '',
      line.itemId ?? '',
      line.periodStart ?? '',
      line.periodEnd ?? '',
    ].join('\u0000');
  const left = recorded.map(identity).sort();
  const right = fresh.map(identity).sort();
  return left.every((line, index) => line === right[index]);
}

function snapshotAgrees(snapshot: HoldReadBack, invoice: StoredInvoice): boolean {
  return (
    snapshot.invoiceId === invoice.id &&
    snapshot.amountCents === invoice.amountCents &&
    snapshot.currency === invoice.currency &&
    (snapshot.dueDate ?? null) === (invoice.dueDate ?? null) &&
    snapshot.autoAdvance === false
  );
}
