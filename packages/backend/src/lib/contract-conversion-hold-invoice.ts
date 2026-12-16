// Holds the first invoice for a conversion and records a mismatch.
//
// The candidate is claimed before Stripe is tagged. A losing candidate is
// reported and not tagged. A full period uses the shared cycle selection, and
// a failed hold is thrown so the webhook, which has Slack, can alert and retry.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { freshDraftForHold, freezeBlockedClaim } from './contract-conversion-blocked-claim.ts';
import { revalidateDraftForWrite } from './contract-conversion-hold-recover.ts';
import {
  freezeUnmarkedDrafts,
  fullPeriodHold,
  noteBlockedReview,
  protectiveOverlap,
  type CycleHoldHooks,
} from './contract-conversion-protective-hold.ts';
import { storedInvoiceId } from './contract-conversion-invoice-draft.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  holdReadBack,
  invoiceMismatch,
  loadInvoiceLines,
  pendingMismatchState,
  stripeReadAt,
} from './contract-conversion-invoice-match.ts';
import { adoptedStubChoice } from './contract-conversion-invoice-preflight.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { observeChangedHold } from './contract-conversion-hold-refresh.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

type HoldInvoiceResult = {
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
};

export async function holdContractInvoice(
  input: { orgId: string; backendConversionId: string; invoiceId: string },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  eventInvoiceId?: string;
  alert?: string;
}> {
  const result = await holdRequestedInvoice(input, deps);
  if (result.invoiceId === input.invoiceId) return result;
  return { ...result, eventInvoiceId: input.invoiceId };
}

async function holdRequestedInvoice(
  input: { orgId: string; backendConversionId: string; invoiceId: string },
  deps: ContractConversionDeps,
): Promise<HoldInvoiceResult> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  const skipped = skipHold(record, input.invoiceId, deps);
  if (skipped) return skipped;
  const unfinished = await finishUnfrozenClaim(record, input.invoiceId, deps);
  if (unfinished) return unfinished;
  const invoice = await deps.stripe.invoices.retrieve(input.invoiceId);
  const hooks = holdHooks();
  if (record.stripeSubscriptionId && !releasedRedelivery(record, invoice)) {
    const overlap = await protectiveOverlap(record, invoice, deps, hooks);
    if (overlap) return overlap;
  }
  const gated = await fullPeriodHold(record, invoice, deps, hooks);
  if (gated?.kind === 'stop') return gated.result;
  const otherInvoiceId = gated?.kind === 'go' ? gated.otherInvoiceId : undefined;
  if (otherInvoiceId) record.otherInvoiceId = otherInvoiceId;
  return holdSelectedDraft(record, invoice, deps);
}

function skipHold(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): ReturnType<typeof heldResult> | ReturnType<typeof holdWhileApplyIsOff> | undefined {
  if (isFinishedConversion(record)) return heldResult(invoiceId, false);
  if (record.firstInvoice && record.invoiceHeld === true && record.firstInvoice.id !== invoiceId) {
    return heldResult(invoiceId, false);
  }
  if (
    record.firstInvoice &&
    record.invoiceHeld !== true &&
    record.firstInvoice.id !== invoiceId &&
    record.otherInvoiceId !== invoiceId
  ) {
    return heldResult(invoiceId, false);
  }
  if (!deps.applyEnabled && !invoiceAwaitingHold(record, invoiceId)) {
    return holdWhileApplyIsOff(record, invoiceId);
  }
  return undefined;
}

async function finishUnfrozenClaim(
  record: ConversionRecord,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<ReturnType<typeof finishHold> | undefined> {
  if (!record.firstInvoice || record.invoiceHeld === true) return undefined;
  if (record.firstInvoice.id !== invoiceId && record.otherInvoiceId !== invoiceId) return undefined;
  const selected = await deps.stripe.invoices.retrieve(record.firstInvoice.id);
  return mentioned(await finishHold(record, selected, deps), record.otherInvoiceId);
}

function holdHooks(): CycleHoldHooks {
  return {
    holdDraft,
    finishHold,
    claimCandidate,
    mentioned,
    heldAlert,
    heldResult,
    waitingCycleEvent,
    releasedRedelivery,
  };
}

async function holdSelectedDraft(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
}> {
  const blocked = blockedHold(record, invoice);
  if (blocked) return blocked;
  assertDraftHold(invoice);
  const candidate = await onlyAdoptedCandidate(record, invoice, deps);
  if (candidate === 'ambiguous') {
    await freezeUnmarkedDrafts(record, deps);
    await noteBlockedReview(record, invoice, 'adopted_invoice_ambiguous', deps);
    return heldAlert(invoice.id, 'adopted_invoice_ambiguous');
  }
  if (!candidate) return heldResult(invoice.id, false);
  if (record.firstInvoice?.id === invoice.id) {
    return mentioned(await finishHold(record, invoice, deps), record.otherInvoiceId);
  }
  if (!canBeFirstInvoice(invoice, record)) return heldResult(invoice.id, false);
  const claimed = await claimCandidate(record, invoice, deps);
  if (claimed === 'other') return heldAlert(invoice.id, 'invoice_claim_lost');
  return mentioned(await finishHold(record, invoice, deps), record.otherInvoiceId);
}

function mentioned(
  result: {
    ok: true;
    action: 'hold_invoice';
    held: boolean;
    invoiceId: string;
    alert?: string;
  },
  otherInvoiceId: string | undefined,
) {
  if (!otherInvoiceId || !result.held) return result;
  const alert = result.alert
    ? `${result.alert} ${otherInvoiceId}`
    : `unrelated_draft ${otherInvoiceId}`;
  return { ...result, alert };
}

async function finishHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<HoldInvoiceResult> {
  try {
    const ready = await freshDraftForHold(record, invoice, deps);
    if (ready === 'not_draft') {
      return { ...heldResult(invoice.id, false), alert: 'invoice_not_draft' };
    }
    await holdDraft(ready, record, deps);
    const read = await deps.stripe.invoices.retrieve(ready.id);
    const readAt = stripeReadAt(deps);
    if (read.auto_advance !== false || read.status !== 'draft') {
      throw new Error('first_invoice_not_held');
    }
    record.invoiceHeld = true;
    record.awaitingCycle = false;
    const lines = await loadInvoiceLines(read, deps);
    const stored = { ...storedFirst(read, record, lines), waitingForRelease: true };
    const holdSnapshot = { ...holdReadBack(read, lines), readAt };
    record.firstInvoice = stored;
    record.holdSnapshot = holdSnapshot;
    const confirmed = await conversionStore(deps.dynamo, deps.billingTableName).confirmHold({
      orgId: record.orgId,
      conversionId: record.conversionId,
      invoice: stored,
      holdSnapshot,
      otherInvoiceId: record.otherInvoiceId,
      version: record.version,
    });
    if (!confirmed)
      return observeChangedHold({ record, read, stored, holdSnapshot, deps }, reportHeld);
    record.version += 1;
    return await reportHeld(record, read, deps);
  } catch (error) {
    if (error instanceof ContractConversionRefused) {
      if (await freezeBlockedClaim(record, invoice, error, deps)) {
        return heldAlert(invoice.id, error.code);
      }
      throw error;
    }
    if (error instanceof Error && error.message.includes('first_invoice_not_held')) throw error;
    throw new Error('first_invoice_not_held');
  }
}

async function claimCandidate(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<'claimed' | 'same' | 'other'> {
  const claimed = await conversionStore(deps.dynamo, deps.billingTableName).claimFirstInvoice({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: storedFirst(invoice, record),
    invoiceId: invoice.id,
    otherInvoiceId: record.otherInvoiceId,
    version: record.version,
  });
  if (claimed === 'claimed' || claimed === 'same') {
    record.draftInvoiceId = invoice.id;
    record.firstInvoice = storedFirst(invoice, record);
  }
  if (claimed === 'claimed') record.version += 1;
  if (claimed === 'same') {
    const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
      record.orgId,
      record.conversionId,
    );
    if (fresh) record.version = fresh.version;
  }
  return claimed;
}

function redeliveredDraft(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
): { ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string; alert?: string } {
  if (
    record.state === 'succeeded' &&
    record.material.mode === 'adopt' &&
    !record.firstInvoice &&
    !record.draftInvoiceId
  ) {
    return heldAlert(invoice.id, 'invoice_not_draft');
  }
  if (releasedRedelivery(record, invoice)) return heldResult(invoice.id, false);
  if (record.firstInvoice?.id === invoice.id || record.draftInvoiceId === invoice.id) {
    return heldAlert(invoice.id, 'invoice_not_draft');
  }
  return heldResult(invoice.id, false);
}

function heldAlert(
  invoiceId: string,
  alert: string,
): { ok: true; action: 'hold_invoice'; held: false; invoiceId: string; alert: string } {
  return { ok: true, action: 'hold_invoice', held: false, invoiceId, alert };
}

async function reportHeld(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<HoldInvoiceResult> {
  const lines = await loadInvoiceLines(invoice, deps);
  if (lines.length === 0) {
    if (record.state === 'applying' && storedInvoiceId(record) === invoice.id) {
      return { ok: true, action: 'hold_invoice', held: true, invoiceId: invoice.id };
    }
    return heldAlert(invoice.id, 'invoice_empty');
  }
  const mismatch = invoiceMismatch(invoice, record, lines);
  if (!mismatch) {
    return { ok: true, action: 'hold_invoice', held: true, invoiceId: invoice.id };
  }
  return alertHeldMismatch(record, invoice, mismatch, deps);
}

function isFinishedConversion(record: ConversionRecord): boolean {
  return record.state === 'abandoned' || record.state === 'superseded' || record.state === 'closed';
}

function invoiceAwaitingHold(record: ConversionRecord, invoiceId: string): boolean {
  if (record.releasedAt || record.firstInvoice?.releasedAt) return false;
  const ours = record.firstInvoice?.id === invoiceId;
  const unfinished =
    record.invoiceHeld !== true &&
    record.firstInvoice !== undefined &&
    (ours || record.otherInvoiceId === invoiceId);
  if (unfinished) return true;
  if (record.state !== 'succeeded') return false;
  if (ours) return true;
  if (record.awaitingCycle === true && !record.firstInvoice) return true;
  return record.material.mode === 'adopt' && !record.firstInvoice;
}

function holdWhileApplyIsOff(
  record: ConversionRecord,
  invoiceId: string,
): { ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string } {
  if (record.state === 'succeeded') return heldResult(invoiceId, false);
  refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
}

function heldResult(
  invoiceId: string,
  held: boolean,
): { ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string } {
  return { ok: true, action: 'hold_invoice', held, invoiceId };
}

async function holdDraft(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice> {
  const fresh = await revalidateDraftForWrite(record, invoice.id, deps);
  return deps.stripe.invoices.update(fresh.id, {
    auto_advance: false,
    metadata: {
      ...(fresh.metadata ?? {}),
      filone_conversion_id: record.conversionId,
      filone_invoice_role: 'first',
    },
  });
}

async function onlyAdoptedCandidate(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<boolean | 'ambiguous'> {
  if (record.material.mode !== 'adopt' || isTaggedFirst(invoice, record)) return true;
  if (record.material.charges.firstInvoiceKind === 'full_period') return true;
  if (!record.stripeSubscriptionId) return false;
  const choice = await adoptedStubChoice(record, deps);
  if (
    choice.refusal?.code === 'adopted_invoice_ambiguous' ||
    (choice.freezeInvoiceIds.length > 0 && !choice.selectedInvoiceId)
  ) {
    return 'ambiguous';
  }
  if (choice.refusal) refuseConversion(choice.refusal.code, choice.refusal.message);
  return choice.selectedInvoiceId === invoice.id;
}

async function alertHeldMismatch(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  mismatch: string,
  deps: ContractConversionDeps,
): Promise<HoldInvoiceResult> {
  const lines = await loadInvoiceLines(invoice, deps);
  const state = mismatchSnapshot(invoice, record, lines, mismatch);
  const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: record.version,
  });
  if (!noted) {
    const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
      record.orgId,
      record.conversionId,
    );
    if (
      fresh?.invoiceMismatch?.review === 'rejected' ||
      fresh?.invoiceMismatch?.review === 'released'
    ) {
      return { ok: true, action: 'hold_invoice', held: true, invoiceId: invoice.id };
    }
    refuseConversion('invoice_not_held', 'The invoice review could not be stored.');
  }
  record.invoiceMismatch = state;
  record.version += 1;
  await writeHoldAudit(record, deps, {
    kind: 'hold',
    actorId: record.approverId ?? record.requesterId,
    at: deps.now.toISOString(),
    outcome: 'mismatch',
    attempt: record.attempt,
    operationId: `hold-${invoice.id}-${mismatch}`,
  });
  return { ok: true, action: 'hold_invoice', held: true, invoiceId: invoice.id, alert: mismatch };
}

function storedFirst(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[] = [...(invoice.lines?.data ?? [])],
): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: lines.map((line) => ({
      description: line.description ?? '',
      amountCents: String(line.amount ?? 0),
    })),
    waitingForRelease: false,
  };
}

function mismatchSnapshot(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  lines: Stripe.InvoiceLineItem[],
  reason: string,
) {
  return pendingMismatchState(invoice, record, lines, reason);
}

function canBeFirstInvoice(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  if (isTaggedFirst(invoice, record)) return true;
  if (record.material.charges.firstInvoiceKind === 'full_period') return true;
  return record.material.mode === 'adopt' && unmarkedAdoptedDraft(invoice, record);
}

function isTaggedFirst(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  return (
    invoice.metadata?.filone_conversion_id === record.conversionId &&
    invoice.metadata?.filone_invoice_role === 'first'
  );
}

function unmarkedAdoptedDraft(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  if (invoice.status !== 'draft') return false;
  const marked = invoice.metadata?.filone_conversion_id;
  if (marked && marked !== record.conversionId) return false;
  const role = invoice.metadata?.filone_invoice_role;
  return !role || role === 'first';
}

function assertInvoiceOwner(record: ConversionRecord, invoice: Stripe.Invoice): void {
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('wrong_customer', 'The invoice belongs to a different customer.');
  }
  const subscription = invoiceSubscriptionId(invoice);
  if (!record.stripeSubscriptionId || subscription !== record.stripeSubscriptionId) {
    refuseConversion('invoice_not_held', "The invoice is not on this conversion's subscription.");
  }
  const marked = invoice.metadata?.filone_conversion_id;
  if (marked && marked !== record.conversionId) {
    refuseConversion('invoice_not_held', 'The invoice belongs to a different conversion.');
  }
}

function blockedHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
):
  | { ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string; alert?: string }
  | undefined {
  if (releasedRedelivery(record, invoice)) return heldResult(invoice.id, false);
  assertInvoiceOwner(record, invoice);
  const storedId = storedInvoiceId(record);
  if (storedId && storedId !== invoice.id) return heldResult(invoice.id, false);
  if (record.firstInvoice && record.firstInvoice.id !== invoice.id) {
    return heldResult(invoice.id, false);
  }
  if (invoice.status !== 'draft') return redeliveredDraft(record, invoice);
  return undefined;
}

async function waitingCycleEvent(
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string; alert?: string }> {
  const lines = await loadInvoiceLines(invoice, deps);
  if (invoice.status === 'draft' && lines.length === 0 && (invoice.amount_due ?? 0) !== 0) {
    return heldAlert(invoice.id, 'invoice_empty');
  }
  return heldResult(invoice.id, false);
}

function releasedRedelivery(record: ConversionRecord, invoice: Stripe.Invoice): boolean {
  return (
    record.firstInvoice?.id === invoice.id &&
    record.firstInvoice.waitingForRelease === false &&
    (record.invoiceHeld === true ||
      record.releasedAt !== undefined ||
      record.firstInvoice.releasedAt !== undefined)
  );
}

function assertDraftHold(invoice: Stripe.Invoice): void {
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_draft', 'Only a draft invoice can be held.');
  }
}

async function requireRecord(
  orgId: string,
  conversionId: string,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  const record = await conversionStore(deps.dynamo, deps.billingTableName).get(orgId, conversionId);
  if (!record || record.orgId !== orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that id.');
  }
  return record;
}

async function writeHoldAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  event: Pick<ConversionAudit, 'kind' | 'actorId' | 'at' | 'outcome' | 'attempt' | 'operationId'>,
): Promise<void> {
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    ...event,
  });
}
