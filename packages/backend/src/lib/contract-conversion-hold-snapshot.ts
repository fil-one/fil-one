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
