/** The invoice retrieved after auto_advance was set false. */
export interface HoldReadBack {
  invoiceId: string;
  status: string | null;
  autoAdvance: boolean;
  amountCents: string;
  currency: string;
  dueDate: string | null;
  snapshotDigest: string;
  lines: {
    description: string;
    amountCents: string;
    priceId: string | null;
    itemId: string | null;
    periodStart: number | null;
    periodEnd: number | null;
  }[];
}
