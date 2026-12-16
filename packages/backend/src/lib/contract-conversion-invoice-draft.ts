// The first invoice is a draft this conversion created, or the one draft
// already open on an adopted subscription.
//
// The draft is held, and its id stored, before its lines are compared.
// A tagged draft with no lines gets the fee line once. A mismatch stays held
// and is refused. A retry requires that same draft.

import type Stripe from 'stripe';

import { acceptOwnedCycleInvoice } from './contract-conversion-cycle.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { revalidateDraftForWrite } from './contract-conversion-hold-recover.ts';
import { recheckLiveSubscription } from './contract-conversion-recheck.ts';
import {
  assertApprovedPeriodClear,
  assertClearExcept,
  adoptedStubChoice,
  assertInvoicesSafe,
  draftQualifiesForHold,
  type DraftSelection,
} from './contract-conversion-invoice-preflight.ts';
import {
  invoiceMatchesApproved,
  invoiceMismatch,
  isIdentifiedFeeLine,
  liveInvoiceLines,
  loadInvoiceLines,
  pendingMismatchState,
} from './contract-conversion-invoice-match.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import {
  confirmStubHold,
  rememberFeeItem,
  retryNotedMismatch,
} from './contract-conversion-stub-hold.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function holdFirstInvoice(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await recheckLiveSubscription(record, deps);
  const subscriptionId = requiredSubscription(record);
  await assertInvoicesSafe(record, deps);
  if (record.material.charges.firstInvoiceKind === 'full_period') {
    await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
    await acceptOwnedCycleInvoice(record, subscriptionId, deps);
    return;
  }
  const storedId = storedInvoiceId(record);
  if (storedId) {
    await assertApprovedPeriodClear(record, subscriptionId, storedId, deps);
    record.firstInvoice = await finishStoredDraft(storedId, record, deps);
    return;
  }
  const tagged = await draftsFor(subscriptionId, record, deps, 'tagged');
  const existing = tagged[0];
  if (existing) {
    await assertApprovedPeriodClear(record, subscriptionId, existing.id, deps);
    record.draftInvoiceId = existing.id;
    record.firstInvoice = await finishDraft(existing, record, deps);
    return;
  }
  if (record.material.mode === 'adopt') {
    await holdAdoptedDraft(subscriptionId, record, deps);
    return;
  }
  await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
  await createHeldInvoice(record, subscriptionId, deps);
}

async function holdAdoptedDraft(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const selection = await adoptedStubChoice(record, deps, subscriptionId);
  if (selection.refusal) refuseConversion(selection.refusal.code, selection.refusal.message);
  const draftId = selection.selectedInvoiceId;
  if (!draftId) {
    await createApprovedStub(subscriptionId, record, deps, selection);
    return;
  }
  const draft = await deps.stripe.invoices.retrieve(draftId);
  const lines = await loadInvoiceLines(draft, deps);
  if (!draftQualifiesForHold(draft, lines, record)) {
    await createApprovedStub(subscriptionId, record, deps, selection);
    return;
  }
  await assertApprovedPeriodClear(record, subscriptionId, draft.id, deps);
  await checkpointDraft(record, draft.id, deps);
  const held = await holdDraftInvoice(draft, record, deps);
  record.firstInvoice = await finishDraft(held, record, deps);
}

async function createApprovedStub(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
  earlier: DraftSelection,
): Promise<void> {
  const again = await adoptedStubChoice(record, deps, subscriptionId);
  if (again.refusal) refuseConversion(again.refusal.code, again.refusal.message);
  if (again.selectedInvoiceId) {
    await adoptSelectedDraft(subscriptionId, record, deps, again.selectedInvoiceId);
    return;
  }
  const tagged = again.taggedInvoiceIds ?? [];
  if (tagged.length === 1 && tagged[0]) {
    await adoptSelectedDraft(subscriptionId, record, deps, tagged[0]);
    return;
  }
  if (tagged.length > 1) {
    refuseConversion(
      'adopted_invoice_ambiguous',
      'More than one draft is already tagged for this conversion.',
    );
  }
  if (choiceGainedADraft(earlier, again)) {
    refuseConversion('invoice_already_exists', 'A draft is already open on this subscription.');
  }
  await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
  await createHeldInvoice(record, subscriptionId, deps);
}

async function adoptSelectedDraft(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
  invoiceId: string,
): Promise<void> {
  const draft = await deps.stripe.invoices.retrieve(invoiceId);
  const lines = await loadInvoiceLines(draft, deps);
  if (!draftQualifiesForHold(draft, lines, record)) {
    refuseConversion('invoice_already_exists', 'A draft is already open on this subscription.');
  }
  await assertApprovedPeriodClear(record, subscriptionId, draft.id, deps);
  await checkpointDraft(record, draft.id, deps);
  const held = await holdDraftInvoice(draft, record, deps);
  record.firstInvoice = await finishDraft(held, record, deps);
}

function choiceGainedADraft(earlier: DraftSelection, again: DraftSelection): boolean {
  return (
    gained(earlier.freezeInvoiceIds, again.freezeInvoiceIds) ||
    gained(earlier.relatedInvoiceIds, again.relatedInvoiceIds)
  );
}

function gained(left: readonly string[], right: readonly string[]): boolean {
  return right.some((id) => !left.includes(id));
}

async function holdDraftInvoice(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const fresh = await revalidateDraftForWrite(record, invoice.id, deps);
  return deps.stripe.invoices.update(fresh.id, {
    auto_advance: false,
    metadata: firstMetadata(record, fresh.metadata),
  });
}

async function finishStoredDraft(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  let invoice = await deps.stripe.invoices.retrieve(invoiceId);
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_held', 'The stored first invoice is no longer a held draft.');
  }
  const lines = await loadInvoiceLines(invoice, deps);
  if (!draftQualifiesForHold(invoice, lines, record)) {
    refuseConversion(
      'invoice_not_held',
      'The stored draft no longer matches the approved first period.',
    );
  }
  if (invoice.auto_advance !== false || !belongsToConversion(invoice, record)) {
    invoice = await holdDraftInvoice(invoice, record, deps);
  }
  record.draftInvoiceId = invoiceId;
  return finishDraft(invoice, record, deps);
}

async function finishDraft(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  const lines = await loadInvoiceLines(invoice, deps);
  if (lines.length === 0) {
    if (invoice.auto_advance !== false) {
      refuseConversion('invoice_not_held', 'The first invoice draft is not held.');
    }
    await checkpointDraft(record, invoice.id, deps);
    const withLine = await addFeeLine(invoice.id, record, deps);
    const added = await loadInvoiceLines(withLine, deps);
    await rememberMismatch(withLine, record, added, deps);
    return confirmStubHold(
      { invoice: withLine, beforeLines: added, record, deps },
      (read, addedLines) => storedInvoice(read, record, addedLines),
    );
  }
  await rememberMismatch(invoice, record, lines, deps);
  return confirmStubHold({ invoice, beforeLines: lines, record, deps }, (read, readLines) =>
    storedInvoice(read, record, readLines),
  );
}

async function rememberMismatch(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  if (invoiceMatchesApproved(invoice, record, lines)) {
    if (record.invoiceMismatch?.review !== 'pending') return;
    const cleared = await store.clearInvoiceMismatch({
      orgId: record.orgId,
      conversionId: record.conversionId,
      version: record.version,
    });
    if (cleared) {
      delete record.invoiceMismatch;
      record.version += 1;
    }
    return;
  }
  if (record.invoiceMismatch && record.invoiceMismatch.review !== 'pending') return;
  const reason = invoiceMismatch(invoice, record, lines) ?? 'fee';
  const state = mismatchState(invoice, record, lines, reason);
  const noted = await store.noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: record.version,
  });
  if (!noted) {
    await retryNotedMismatch(record, state, deps);
    return;
  }
  record.invoiceMismatch = state;
  record.version += 1;
}

async function createHeldInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  // A full period, including a comp, is Stripe's cycle invoice. No fee line.
  if (record.material.charges.firstInvoiceKind === 'full_period') {
    await acceptOwnedCycleInvoice(record, subscriptionId, deps);
    return;
  }
  await assertApprovedPeriodClear(record, subscriptionId, undefined, deps);
  const terms = record.material.terms;
  const created = await deps.stripe.invoices.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      subscription: subscriptionId,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      collection_method: terms.collectionMethod,
      ...(terms.daysUntilDue !== null ? { days_until_due: terms.daysUntilDue } : {}),
      metadata: firstMetadata(record),
    },
    { idempotencyKey: `contract-invoice-${record.conversionId}` },
  );
  record.draftInvoiceId = created.id;
  await checkpointDraft(record, created.id, deps);
  record.firstInvoice = await finishDraft(created, record, deps);
}

async function checkpointDraft(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const saved = await store.rememberDraft({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoiceId,
    version: record.version,
  });
  if (saved === 'other') {
    refuseConversion(
      'invoice_not_held',
      'A different draft is already stored for this conversion.',
    );
  }
  if (saved === 'lost') {
    const fresh = await store.get(record.orgId, record.conversionId);
    if (fresh?.draftInvoiceId === invoiceId) {
      record.version = fresh.version;
      record.draftInvoiceId = invoiceId;
      return;
    }
    if (fresh?.draftInvoiceId) {
      refuseConversion(
        'invoice_not_held',
        'A different draft is already stored for this conversion.',
      );
    }
    refuseConversion('invoice_not_held', 'The draft could not be stored.');
  }
  record.draftInvoiceId = invoiceId;
  if (saved === 'saved') {
    record.version += 1;
    return;
  }
  const fresh = await store.get(record.orgId, record.conversionId);
  if (fresh) record.version = fresh.version;
}

function firstMetadata(
  record: ConversionRecord,
  existing?: Stripe.Metadata | null,
): Record<string, string> {
  return {
    ...(existing ?? {}),
    filone_conversion_id: record.conversionId,
    filone_invoice_role: 'first',
  };
}

async function addFeeLine(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const approved = record.material.charges.firstInvoice;
  const line = approved.lines[0];
  if (!line) {
    refuseConversion('invoice_mismatch', 'The approved first invoice has no fee line.');
  }
  await assertInvoicesSafe(record, deps);
  await assertFeeDraftStillEmpty(invoiceId, record, deps);
  // Amount and a recurring price cannot go together. The stub is an amount.
  const created = await deps.stripe.invoiceItems.create(
    {
      customer: record.material.snapshot.storedStripeCustomerId,
      invoice: invoiceId,
      amount: Number(line.amountCents),
      currency: record.material.terms.currency,
      description: line.description,
      period: { start: unix(approved.periodStart), end: unix(approved.periodEnd) },
      metadata: { filone_conversion_id: record.conversionId },
    },
    { idempotencyKey: `contract-invoice-item-${record.conversionId}` },
  );
  const itemId = createdItemId(created);
  record.feeInvoiceItemId = itemId;
  await rememberFeeItem(record, itemId, deps);
  return deps.stripe.invoices.retrieve(invoiceId);
}

function createdItemId(created: unknown): string {
  if (
    typeof created === 'object' &&
    created !== null &&
    'id' in created &&
    typeof created.id === 'string' &&
    created.id !== ''
  ) {
    return created.id;
  }
  refuseConversion('invoice_not_held', 'Stripe did not return the fee invoice item.');
}

async function assertFeeDraftStillEmpty(
  invoiceId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = requiredSubscription(record);
  const invoice = await deps.stripe.invoices.retrieve(invoiceId);
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_draft', 'The fee draft is no longer a draft.');
  }
  const lines = await loadInvoiceLines(invoice, deps);
  if (lines.some((line) => lineBlocksTheFee(line, record))) {
    refuseConversion('invoice_already_exists', 'The draft already has a fee or a credit.');
  }
  await assertClearExcept(record, subscriptionId, invoiceId, deps);
}

function lineBlocksTheFee(line: Stripe.InvoiceLineItem, record: ConversionRecord): boolean {
  if ((line.amount ?? 0) !== 0) return true;
  return isIdentifiedFeeLine(line, record);
}

async function draftsFor(
  subscriptionId: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
  which: 'tagged' | 'unmarked',
) {
  let drafts;
  try {
    drafts = await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status: 'draft',
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('invoice_mismatch', 'The subscription drafts could not be read.');
    }
    throw error;
  }
  const matched: Stripe.Invoice[] = [];
  for (const candidate of drafts) {
    const full = await deps.stripe.invoices.retrieve(candidate.id);
    const tagged = belongsToConversion(full, record);
    if (which === 'tagged' ? tagged : !tagged && !full.metadata?.filone_conversion_id) {
      matched.push(full);
    }
  }
  return matched;
}

function belongsToConversion(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

function mismatchState(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
  reason: string,
) {
  return pendingMismatchState(invoice, record, lines, reason);
}

function storedInvoice(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines?: Stripe.InvoiceLineItem[],
): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: liveInvoiceLines(invoice, lines),
    waitingForRelease: true,
  };
}

/** The one candidate both apply and the invoice worker read and write. */
export function storedInvoiceId(record: ConversionRecord): string | undefined {
  return record.draftInvoiceId;
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
