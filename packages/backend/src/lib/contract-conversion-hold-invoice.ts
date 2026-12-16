// Holds the first invoice for a conversion and records a mismatch.
//
// The candidate is claimed before Stripe is tagged. A losing candidate is
// reported and not tagged. A full period uses the shared cycle selection, and
// a failed hold is thrown so the webhook, which has Slack, can alert and retry.

import type Stripe from 'stripe';

import { planCycleHold } from './contract-conversion-cycle.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  holdUnmarkedDrafts,
  storedInvoiceId,
  unmarkedDraftCount,
} from './contract-conversion-invoice-draft.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  invoiceMismatch,
  loadInvoiceLines,
  pendingMismatchState,
} from './contract-conversion-invoice-match.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

export async function holdContractInvoice(
  input: { orgId: string; backendConversionId: string; invoiceId: string },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
}> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (isFinishedConversion(record)) return heldResult(input.invoiceId, false);
  if (!deps.applyEnabled && !invoiceAwaitingHold(record, input.invoiceId)) {
    return holdWhileApplyIsOff(record, input.invoiceId);
  }
  const invoice = await deps.stripe.invoices.retrieve(input.invoiceId);
  const fullPeriod = await fullPeriodHold(record, invoice, deps);
  if (fullPeriod) return fullPeriod;
  const blocked = blockedHold(record, invoice);
  if (blocked) return blocked;
  assertDraftHold(invoice);
  const candidate = await onlyAdoptedCandidate(record, invoice, deps);
  if (candidate === 'ambiguous') {
    return heldAlert(invoice.id, 'adopted_invoice_ambiguous');
  }
  if (!candidate) return heldResult(invoice.id, false);
  if (record.firstInvoice?.id === invoice.id) {
    return finishHold(record, invoice, deps);
  }
  if (!canBeFirstInvoice(invoice, record)) return heldResult(invoice.id, false);
  const claimed = await claimCandidate(record, invoice, deps);
  if (claimed === 'other') {
    return {
      ok: true,
      action: 'hold_invoice',
      held: false,
      invoiceId: invoice.id,
      alert: 'invoice_claim_lost',
    };
  }
  return finishHold(record, invoice, deps);
}

async function finishHold(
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
  try {
    await holdDraft(invoice, record, deps);
    const read = await deps.stripe.invoices.retrieve(invoice.id);
    if (read.auto_advance !== false || read.status !== 'draft') {
      throw new Error('first_invoice_not_held');
    }
    record.invoiceHeld = true;
    record.awaitingCycle = false;
    if (record.firstInvoice) record.firstInvoice.waitingForRelease = true;
    const confirmed = await conversionStore(deps.dynamo, deps.billingTableName).confirmHold({
      orgId: record.orgId,
      conversionId: record.conversionId,
      invoice: record.firstInvoice ?? storedFirst(read, record),
      version: record.version,
    });
    if (!confirmed) throw new Error('first_invoice_not_held');
    record.version += 1;
    return reportHeld(record, read, deps);
  } catch (error) {
    if (error instanceof ContractConversionRefused) throw error;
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
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
}> {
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
  if (ours && record.invoiceHeld !== true) return true;
  if (record.state !== 'succeeded') return false;
  if (ours) return true;
  if (record.awaitingCycle === true && !record.firstInvoice) return true;
  if (record.material.mode === 'adopt' && !record.firstInvoice) return true;
  return false;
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
  return deps.stripe.invoices.update(invoice.id, {
    auto_advance: false,
    metadata: {
      ...(invoice.metadata ?? {}),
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
  const count = await unmarkedDraftCount(record.stripeSubscriptionId, record, deps);
  if (count > 1) {
    await holdUnmarkedDrafts(record.stripeSubscriptionId, record, deps);
    return 'ambiguous';
  }
  return count === 1;
}

async function alertHeldMismatch(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  mismatch: string,
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: true;
  invoiceId: string;
  alert?: string;
}> {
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

function storedFirst(invoice: Stripe.Invoice, record: ConversionRecord): StoredInvoice {
  return {
    id: invoice.id,
    amountCents: String(invoice.amount_due ?? 0),
    currency: invoice.currency ?? record.material.terms.currency,
    dueDate: invoice.due_date ? new Date(invoice.due_date * 1000).toISOString() : null,
    lines: (invoice.lines?.data ?? []).map((line) => ({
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

async function fullPeriodHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<
  { ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string; alert?: string } | undefined
> {
  if (record.material.charges.firstInvoiceKind !== 'full_period') return undefined;
  if (!record.stripeSubscriptionId) return heldResult(invoice.id, false);
  const plan = await planCycleHold(record, record.stripeSubscriptionId, deps);
  if (plan.action === 'foreign') {
    refuseConversion('invoice_not_held', 'The invoice belongs to a different conversion.');
  }
  if (plan.action === 'many') return heldAlert(invoice.id, 'adopted_invoice_ambiguous');
  if (plan.action === 'finalized') {
    if (releasedRedelivery(record, invoice)) return heldResult(invoice.id, false);
    return plan.invoiceId === invoice.id
      ? heldAlert(invoice.id, 'invoice_not_draft')
      : heldResult(invoice.id, false);
  }
  if (plan.action === 'other') return heldAlert(plan.invoiceId, 'unrelated_draft');
  if (plan.action === 'wait') return waitingCycleEvent(invoice, deps);
  if (plan.invoice.id !== invoice.id) return heldResult(invoice.id, false);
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
