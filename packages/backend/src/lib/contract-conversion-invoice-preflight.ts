// Drafts and overlapping invoices are classified before a customer-visible write.
//
// Ambiguous or foreign drafts, and an open or paid invoice whose lines cover
// the approved period, stop commit, tag, and close-out. The selected invoice
// is the only one left out of the overlap check.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { priorFeeCovers } from './contract-conversion-invoice-guard.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  isProtectiveFeeLine,
  loadInvoiceLines,
  priorLineCovers,
} from './contract-conversion-invoice-match.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function assertInvoicesSafe(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId =
    record.stripeSubscriptionId ?? record.material.terms.stripeSubscriptionId ?? undefined;
  if (!subscriptionId) return;
  await assertDraftsSafe({
    record,
    subscriptionId,
    excludedInvoiceId: undefined,
    otherFees: 'duplicate',
    deps,
  });
  await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
}

export async function assertClearExcept(
  record: ConversionRecord,
  subscriptionId: string,
  excludedInvoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (await hasPriorFee(record, subscriptionId, excludedInvoiceId, deps)) {
    refuseConversion(
      'stripe_already_invoiced',
      'Stripe already has an open or paid invoice for this period.',
    );
  }
  await assertDraftsSafe({
    record,
    subscriptionId,
    excludedInvoiceId,
    otherFees: 'any',
    deps,
  });
}

export async function hasPriorFee(
  record: ConversionRecord,
  subscriptionId: string,
  excludedInvoiceId: string | undefined,
  deps: ContractConversionDeps,
): Promise<boolean> {
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  for (const status of ['open', 'paid'] as const) {
    const listed = await listInvoices(subscriptionId, status, deps);
    for (const invoice of listed) {
      if (invoice.id === excludedInvoiceId) continue;
      const full = await deps.stripe.invoices.retrieve(invoice.id);
      if (full.id === excludedInvoiceId) continue;
      if (invoiceSubscriptionId(full) !== subscriptionId) continue;
      if (await priorFeeCovers(full, { start, end }, record, deps)) return true;
    }
  }
  return false;
}

export async function assertApprovedPeriodClear(
  record: ConversionRecord,
  subscriptionId: string,
  excludedInvoiceId: string | undefined,
  deps: ContractConversionDeps,
): Promise<void> {
  if (await hasPriorFee(record, subscriptionId, excludedInvoiceId, deps)) {
    refuseConversion(
      'stripe_already_invoiced',
      'Stripe already has an open or paid invoice for this period.',
    );
  }
}

async function listInvoices(
  subscriptionId: string,
  status: 'draft' | 'open' | 'paid',
  deps: ContractConversionDeps,
) {
  try {
    return await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('invoice_mismatch', 'The subscription invoices could not be read.');
    }
    throw error;
  }
}

/** The draft apply, the worker, and the cycle plan all use this selection. */
export async function adoptedStubChoice(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  subscriptionId?: string,
): Promise<DraftSelection> {
  const id = subscriptionId ?? record.stripeSubscriptionId;
  if (!id) {
    return {
      excludedInvoiceIds: [],
      freezeInvoiceIds: [],
      relatedInvoiceIds: [],
      taggedInvoiceIds: [],
    };
  }
  return selectDrafts(record, id, deps);
}

async function assertDraftsSafe(input: {
  record: ConversionRecord;
  subscriptionId: string;
  excludedInvoiceId: string | undefined;
  otherFees: 'duplicate' | 'any';
  deps: ContractConversionDeps;
}): Promise<void> {
  const selection = await selectDrafts(input.record, input.subscriptionId, input.deps, {
    excludedInvoiceId: input.excludedInvoiceId,
    otherFees: input.otherFees,
  });
  if (selection.refusal) refuseConversion(selection.refusal.code, selection.refusal.message);
}

export interface DraftSelection {
  selectedInvoiceId?: string;
  excludedInvoiceIds: string[];
  freezeInvoiceIds: string[];
  /** A genuine cycle, or a draft with an identified fee overlapping the approved period. */
  relatedInvoiceIds: string[];
  /** Drafts already tagged as this conversion's first invoice. */
  taggedInvoiceIds: string[];
  refusal?: { code: 'invoice_already_exists' | 'adopted_invoice_ambiguous'; message: string };
}

/** The draft apply, the worker, and the cycle plan all classify with this. */
export async function selectDrafts(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
  options?: { excludedInvoiceId?: string; otherFees?: 'duplicate' | 'any' },
): Promise<DraftSelection> {
  const notes = await draftNotes(record, subscriptionId, options?.excludedInvoiceId, deps);
  const refusal = draftRefusal(notes, record, options?.otherFees ?? 'duplicate');
  const open = adoptableDrafts(notes);
  const tagged = notes.some((note) => note.kind === 'tagged');
  const ambiguous = open.length > 1 || (tagged && open.length > 0);
  return {
    ...(open.length === 1 && !refusal ? { selectedInvoiceId: open[0]?.id } : {}),
    excludedInvoiceIds: notes.filter((note) => isExcludedDraft(note)).map((note) => note.id),
    freezeInvoiceIds: ambiguous
      ? notes.filter((note) => isAmbiguousFreezeTarget(note)).map((note) => note.id)
      : [],
    relatedInvoiceIds: notes.filter((note) => isRelatedCandidate(note)).map((note) => note.id),
    taggedInvoiceIds: notes.filter((note) => note.ownedFirst).map((note) => note.id),
    ...(refusal ? { refusal } : {}),
  };
}

function adoptableDrafts(notes: DraftNote[]): DraftNote[] {
  // Excluded drafts are never selected. A populated unrelated draft is one of
  // them, so it is not tagged or frozen, and it does not count as ambiguity.
  return notes.filter(
    (note) =>
      !isExcludedDraft(note) &&
      note.kind !== 'tagged' &&
      note.kind !== 'foreign' &&
      note.kind !== 'offset_fee',
  );
}

function isExcludedDraft(note: DraftNote): boolean {
  if (note.kind === 'predecessor') return true;
  return note.kind === 'unrelated' && note.lineCount > 0;
}

function isAmbiguousFreezeTarget(note: DraftNote): boolean {
  if (note.kind === 'predecessor' || note.kind === 'foreign' || note.kind === 'tagged')
    return false;
  if (note.kind === 'unrelated' && note.lineCount > 0) return false;
  return true;
}

function isRelatedCandidate(note: DraftNote): boolean {
  return note.related;
}

async function draftNotes(
  record: ConversionRecord,
  subscriptionId: string,
  excludedInvoiceId: string | undefined,
  deps: ContractConversionDeps,
): Promise<DraftNote[]> {
  const listed = await listInvoices(subscriptionId, 'draft', deps);
  const notes: DraftNote[] = [];
  for (const invoice of listed) {
    if (invoice.id === excludedInvoiceId) continue;
    const full = await deps.stripe.invoices.retrieve(invoice.id);
    if (full.id === excludedInvoiceId) continue;
    if (invoiceSubscriptionId(full) !== subscriptionId) continue;
    const lines = await loadInvoiceLines(full, deps);
    notes.push({
      id: full.id,
      kind: classifyLoadedDraft(full, lines, record),
      lineCount: lines.length,
      related: isRelatedDraft(full, lines, record),
      ownedFirst: ownedFirstInvoice(full, record),
    });
  }
  return notes;
}

type DraftKind =
  | 'foreign'
  | 'predecessor'
  | 'candidate'
  | 'manual_fee'
  | 'tagged'
  | 'unrelated'
  | 'offset_fee';

interface DraftNote {
  id: string;
  kind: DraftKind;
  lineCount: number;
  related: boolean;
  /** This conversion's metadata and the first-invoice role, whatever the kind. */
  ownedFirst: boolean;
}

function ownedFirstInvoice(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

function draftRefusal(
  notes: DraftNote[],
  record: ConversionRecord,
  otherFees: 'duplicate' | 'any',
): DraftSelection['refusal'] {
  if (notes.some((note) => note.kind === 'foreign')) {
    return { code: 'invoice_already_exists', message: 'A draft belongs to another conversion.' };
  }
  if (notes.some((note) => note.kind === 'offset_fee')) {
    return {
      code: 'invoice_already_exists',
      message: 'The draft already has a fee or a credit.',
    };
  }
  const fees = notes.filter((note) => note.kind === 'candidate' || note.kind === 'manual_fee');
  const feeLimit = otherFees === 'any' ? 0 : 1;
  if (fees.length > feeLimit) {
    return {
      code: 'invoice_already_exists',
      message: 'More than one invoice covers the approved first period.',
    };
  }
  if (
    record.material.charges.firstInvoiceKind === 'full_period' &&
    notes.some((note) => note.kind === 'manual_fee')
  ) {
    return {
      code: 'invoice_already_exists',
      message: 'A manual invoice already covers the approved first period.',
    };
  }
  const tagged = notes.some((note) => note.kind === 'tagged');
  // A populated unrelated draft is excluded from selection, so it is not the unmarked draft in this pair.
  const unmarked = notes.some(
    (note) =>
      !isExcludedDraft(note) &&
      (note.kind === 'unrelated' || note.kind === 'candidate' || note.kind === 'manual_fee'),
  );
  if (tagged && unmarked) {
    return {
      code: 'adopted_invoice_ambiguous',
      message: 'The subscription has a tagged draft and an unmarked draft.',
    };
  }
  if (record.material.charges.firstInvoiceKind === 'full_period') return undefined;
  const open = adoptableDrafts(notes);
  if (open.length > 1) {
    return {
      code: 'adopted_invoice_ambiguous',
      message: 'The adopted subscription has more than one unmarked draft.',
    };
  }
  return undefined;
}

export function classifyLoadedDraft(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): DraftKind {
  const owner = invoice.metadata?.filone_conversion_id;
  if (owner && owner !== record.conversionId) return 'foreign';
  // A subscription_cycle fee for the approved period is a candidate before any
  // credit or zero-total check. A finalized one stays finalized.
  if (isCycleCandidate(invoice, lines, record)) return 'candidate';
  // The conversion's own checkpointed stub can round to zero. That is not a
  // hidden fee, and it is not an unmarked zero draft.
  if (isCheckpointedOwnStub(invoice, lines, record)) return 'tagged';
  if (feeHiddenOnDraft(invoice, lines, record)) return 'offset_fee';
  if (isZeroPredecessor(invoice, lines, record)) return 'predecessor';
  if (manualFeeCovers(lines, record)) return 'manual_fee';
  if (owner === record.conversionId) return 'tagged';
  return 'unrelated';
}

function isCycleCandidate(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  // A stub is not waiting for Stripe's cycle invoice. A cycle draft on a stub
  // is judged as a fee, including one hidden by a credit.
  if (record.material.charges.firstInvoiceKind !== 'full_period') return false;
  if (invoice.billing_reason !== 'subscription_cycle') return false;
  return lines.some((line) => approvedFeeLine(line, record));
}

/**
 * A stub draft may be tagged while it is empty, the approved fee, or already
 * owned by this conversion. A full period may be tagged only when it is the
 * genuine exact-period cycle candidate. A populated unrelated draft is not.
 */
export function draftQualifiesForHold(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (invoice.status !== 'draft') return false;
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) return false;
  const subscriptionId =
    record.stripeSubscriptionId ?? record.material.terms.stripeSubscriptionId ?? undefined;
  if (subscriptionId && invoiceSubscriptionId(invoice) !== subscriptionId) return false;
  const owner = invoice.metadata?.filone_conversion_id;
  // A foreign id is refused before the full-period branch. Planning, recovery,
  // the write recheck, and the hold read-back all use this predicate.
  if (owner && owner !== record.conversionId) return false;
  if (record.material.charges.firstInvoiceKind === 'full_period') {
    return isCycleCandidate(invoice, lines, record);
  }
  if (owner === record.conversionId) return true;
  if (owner) return false;
  const kind = classifyLoadedDraft(invoice, lines, record);
  if (kind === 'foreign' || kind === 'offset_fee' || kind === 'predecessor') return false;
  if (kind === 'unrelated' && lines.length > 0) return false;
  return true;
}

/**
 * A secondary freeze needs the fee price, the fee subscription item, or the
 * checkpointed fee invoice item, and a period that overlaps the approved one.
 * A missing period or conversion metadata can refuse the draft. It does not freeze it.
 */
export function isFreezableRelatedLine(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): boolean {
  if (!line.period) return false;
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  if (!(line.period.start < end && line.period.end > start)) return false;
  const price = line.pricing?.price_details?.price;
  const item = line.parent?.subscription_item_details?.subscription_item;
  const invoiceItem = line.parent?.invoice_item_details?.invoice_item;
  if (record.feePriceId && price === record.feePriceId) return true;
  if (record.feeSubscriptionItemId && item === record.feeSubscriptionItemId) return true;
  return Boolean(record.feeInvoiceItemId && invoiceItem === record.feeInvoiceItemId);
}

/** A cycle candidate, or an identified fee whose period overlaps the approved one. */
export function isRelatedDraft(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (isCycleCandidate(invoice, lines, record)) return true;
  return lines.some(
    (line) => isProtectiveFeeLine(line, record) && feePeriodOverlapsApproved(line, record),
  );
}

function approvedFeeLine(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  // A manual invoice item is not Stripe's cycle fee, even on the approved price.
  if (manualInvoiceItem(line)) return false;
  const price = line.pricing?.price_details?.price;
  const item = line.parent?.subscription_item_details?.subscription_item;
  const priceMatches = typeof price === 'string' && price === record.feePriceId;
  const itemMatches = typeof item === 'string' && item === record.feeSubscriptionItemId;
  if (!priceMatches && !itemMatches) return false;
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  return line.period?.start === start && line.period?.end === end;
}

function manualInvoiceItem(line: Stripe.InvoiceLineItem): boolean {
  const invoiceItem = line.parent?.invoice_item_details?.invoice_item;
  return typeof invoiceItem === 'string' && invoiceItem.length > 0;
}

function manualFeeCovers(lines: Stripe.InvoiceLineItem[], record: ConversionRecord): boolean {
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  return lines.some((line) => priorLineCovers(line, record, start, end));
}

function feeHiddenOnDraft(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  const anchor = unix(record.material.anchorAt);
  const hidden = lines.some(
    (line) =>
      isProtectiveFeeLine(line, record) &&
      feePeriodOverlapsApproved(line, record) &&
      !isCompedFeeLine(line, anchor, record),
  );
  if (!hidden) return false;
  if (lines.some((line) => (line.amount ?? 0) < 0)) return true;
  return (invoice.amount_due ?? 0) === 0 && (invoice.total ?? 0) === 0;
}

function feePeriodOverlapsApproved(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
): boolean {
  // A fee with no period fails closed: it can still hide the approved fee.
  if (!line.period) return true;
  const start = unix(record.material.charges.firstInvoice.periodStart);
  const end = unix(record.material.charges.firstInvoice.periodEnd);
  return line.period.start < end && line.period.end > start;
}

function isCheckpointedOwnStub(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (record.material.charges.firstInvoiceKind === 'full_period') return false;
  const storedId = record.draftInvoiceId ?? record.firstInvoice?.id;
  if (!storedId || invoice.id !== storedId) return false;
  if (invoice.metadata?.filone_conversion_id !== record.conversionId) return false;
  const itemId = record.feeInvoiceItemId;
  const marked = itemId
    ? lines.some((line) => line.parent?.invoice_item_details?.invoice_item === itemId)
    : lines.some((line) => line.metadata?.filone_conversion_id === record.conversionId);
  if (!marked) return false;
  const approved = record.material.charges.firstInvoice;
  const start = unix(approved.periodStart);
  const end = unix(approved.periodEnd);
  if (lines.length !== approved.lines.length) return false;
  return approved.lines.every((want, index) => {
    const line = lines[index];
    return (
      line !== undefined &&
      String(line.amount ?? 0) === want.amountCents &&
      line.period?.start === start &&
      line.period?.end === end
    );
  });
}

function isZeroPredecessor(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  record: ConversionRecord,
): boolean {
  if (invoice.status !== 'draft') return false;
  if (lines.length === 0) return false;
  if (lines.some((line) => (line.amount ?? 0) < 0)) return false;
  if ((invoice.amount_due ?? 0) !== 0 || (invoice.total ?? 0) !== 0) return false;
  const anchor = unix(record.material.anchorAt);
  if (lines.some((line) => feeLineBlocksPredecessor(line, record, anchor))) return false;
  return lines.every((line) => (line.period?.end ?? anchor) <= anchor);
}

function feeLineBlocksPredecessor(
  line: Stripe.InvoiceLineItem,
  record: ConversionRecord,
  anchor: number,
): boolean {
  return isProtectiveFeeLine(line, record) && !isCompedFeeLine(line, anchor, record);
}

function isCompedFeeLine(
  line: Stripe.InvoiceLineItem,
  anchor: number,
  record: ConversionRecord,
): boolean {
  // The comped month is a full-period predecessor. A stub does not treat a
  // zero fee line that ends at the anchor as comped.
  if (record.material.charges.firstInvoiceKind !== 'full_period') return false;
  return (line.amount ?? 0) === 0 && (line.period?.end ?? anchor + 1) <= anchor;
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
