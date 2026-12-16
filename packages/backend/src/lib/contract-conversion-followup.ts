// Release, close, hold, and handoff.
//
// Release claims the record before it talks to Stripe, and a repeat keeps the
// first actor and time. An adopted first invoice is held before its lines are
// compared, and a mismatch stays held. A later invoice is left automatic.
// Close refuses while apply is running or anything may have been written.
// Handoff records who will finish a conversion that has written.

import type Stripe from 'stripe';

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { unmarkedDraftCount } from './contract-conversion-invoice-draft.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { invoiceMismatch } from './contract-conversion-invoice-match.ts';
import { collectInvoiceForRelease } from './contract-conversion-release.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { finishStoredTerminal } from './contract-conversion-record-terminal.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

export async function releaseFirstInvoice(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  assertReleaseAllowed(deps);
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  assertCardReleaseAllowed(record, deps);
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const begun = await store.beginRelease({
    orgId: record.orgId,
    conversionId: record.conversionId,
    actorId: input.actor.id,
    now: deps.now,
  });
  if (begun === 'already') return releasedView(record);
  if (begun !== 'claimed') {
    refuseConversion('release_not_ready', 'Release needs a succeeded apply and a waiting invoice.');
  }
  return finishClaimedRelease(record, input.actor.id, deps);
}

function assertReleaseAllowed(deps: ContractConversionDeps): void {
  if (!deps.applyEnabled) {
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  }
}

function assertCardReleaseAllowed(record: ConversionRecord, deps: ContractConversionDeps): void {
  if (
    record.material.terms.collectionMethod === 'charge_automatically' &&
    !deps.cardConversionEnabled
  ) {
    refuseConversion(
      'card_conversion_unproven',
      'Card contracts stay off until the first-invoice hold is proven.',
    );
  }
}

async function finishClaimedRelease(
  record: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const claimed = await store.get(record.orgId, record.conversionId);
  if (!claimed?.firstInvoice) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  try {
    return await finishCollectedRelease(claimed, actorId, deps);
  } catch (error) {
    const recorded =
      error instanceof ContractConversionRefused &&
      (error.code === 'invoice_unpaid' || error.code === 'invoice_payment_uncertain');
    if (!recorded) {
      await store.clearReleaseClaim({
        orgId: claimed.orgId,
        conversionId: claimed.conversionId,
        actorId,
        version: claimed.version,
      });
    }
    throw error;
  }
}

async function finishCollectedRelease(
  claimed: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const collected = await collectInvoiceForRelease(claimed, deps);
  if (!collected.ok) return refuseUncollected(claimed, collected.kind, deps);
  const at = deps.now.toISOString();
  const invoice = releasedInvoice(claimed, actorId, at, collected.status);
  const operationId = claimed.releaseOperationId;
  if (!operationId) {
    refuseConversion('release_not_ready', 'Release has no operation id.');
  }
  const finished = await store.finishRelease({
    orgId: claimed.orgId,
    conversionId: claimed.conversionId,
    actorId,
    at,
    invoice,
    version: claimed.version,
    operationId,
  });
  if (!finished) return releaseRecordedBySomeoneElse(claimed, deps);
  await writeAudit(claimed, deps, {
    kind: 'release',
    actorId,
    at,
    outcome: 'released',
    attempt: claimed.attempt,
    operationId,
    ...(claimed.approverId ? { approverId: claimed.approverId } : {}),
  });
  return { ok: true, action: 'release', invoiceId: invoice.id, waitingForRelease: false };
}

function releasedInvoice(
  record: ConversionRecord,
  actorId: string,
  at: string,
  status: string | null,
): StoredInvoice {
  const current = record.firstInvoice;
  if (!current) refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  return {
    ...current,
    waitingForRelease: false,
    ...(status ? { paymentStatus: status } : {}),
    ...(record.material.terms.collectionMethod === 'send_invoice' ? { sentAt: at } : {}),
    releasedBy: actorId,
    releasedAt: at,
  };
}

async function refuseUncollected(
  record: ConversionRecord,
  kind: 'unpaid' | 'uncertain',
  deps: ContractConversionDeps,
): Promise<never> {
  await recordUncollected(record, kind, deps);
  if (kind === 'unpaid') {
    refuseConversion(
      'invoice_unpaid',
      'The card invoice is not paid. It was not recorded as released.',
    );
  }
  refuseConversion(
    'invoice_payment_uncertain',
    'The invoice payment result is uncertain. It was not recorded as released.',
  );
}

async function releaseRecordedBySomeoneElse(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  const again = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (again?.releasedAt) return releasedView(again);
  refuseConversion('release_not_ready', 'The release was recorded by someone else.');
}

export async function closeContractConversion(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'close'; state: 'closed' }> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (record.state === 'closed') return { ok: true, action: 'close', state: 'closed' };
  const allowed = input.actor.id === record.requesterId || deps.allowlist.includes(input.actor.id);
  if (!allowed) {
    refuseConversion('requester_not_allowed', 'The actor cannot close this conversion.');
  }
  if (
    record.state === 'applying' ||
    record.outcomeUncertain ||
    record.anythingWritten ||
    !record.safeToClose
  ) {
    refuseConversion(
      'not_safe_to_close',
      'Something was written, or apply is still running, so this conversion cannot be closed.',
    );
  }
  const closedAt = deps.now.toISOString();
  const finished = await finishStoredTerminal(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    from: record.state,
    state: 'closed',
    actorId: input.actor.id,
    at: closedAt,
    requireNothingWritten: true,
  });
  if (!finished) {
    refuseConversion('not_safe_to_close', 'The conversion changed before it could be closed.');
  }
  await writeAudit(record, deps, {
    kind: 'close',
    actorId: input.actor.id,
    at: closedAt,
    outcome: 'closed',
    attempt: record.attempt,
    operationId: `close-${closedAt}`,
  });
  return { ok: true, action: 'close', state: 'closed' };
}

export async function handoffContractConversion(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'handoff';
  state: ConversionRecord['state'];
  handedOffTo: string;
  lastFailedStep: string | null;
}> {
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (record.state === 'applying') {
    refuseConversion('conversion_in_progress', 'Apply is still running. Hand off after it stops.');
  }
  if (record.state !== 'failed') {
    refuseConversion('handoff_not_failed', 'Hand off only a failed conversion.');
  }
  if (!record.anythingWritten && !record.outcomeUncertain) {
    refuseConversion('handoff_not_needed', 'Nothing was written. Close this conversion instead.');
  }
  const at = deps.now.toISOString();
  record.handedOffTo = input.actor.id;
  record.handedOffAt = at;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  await store.save(record);
  await writeAudit(record, deps, {
    kind: 'handoff',
    actorId: input.actor.id,
    at,
    outcome: 'handed_off',
    attempt: record.attempt,
    approverId: input.actor.id,
    operationId: `handoff-${record.version}-${at}`,
  });
  return {
    ok: true,
    action: 'handoff',
    state: record.state,
    handedOffTo: input.actor.id,
    lastFailedStep: record.lastFailedStep ?? null,
  };
}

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
  if (!deps.applyEnabled && !adoptionWaiting(record, input.invoiceId)) {
    return holdWhileApplyIsOff(record, input.invoiceId);
  }
  const invoice = await deps.stripe.invoices.retrieve(input.invoiceId);
  assertInvoiceOwner(record, invoice);
  if (record.firstInvoice && record.firstInvoice.id !== invoice.id) {
    return heldResult(invoice.id, false);
  }
  assertDraftHold(record, invoice);
  if (!(await onlyAdoptedCandidate(record, invoice, deps))) {
    return heldResult(invoice.id, false);
  }
  if (record.firstInvoice?.id === invoice.id) {
    await holdDraft(invoice, record, deps);
    return heldResult(invoice.id, true);
  }
  if (!canBeFirstInvoice(invoice, record)) return heldResult(invoice.id, false);
  const held = await holdDraft(invoice, record, deps);
  const mismatch = lineMismatch(held, record);
  if (mismatch) return alertHeldMismatch(record, held.id, mismatch, deps);
  const claimed = await conversionStore(deps.dynamo, deps.billingTableName).claimFirstInvoice({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: storedFirst(held, record),
    invoiceId: held.id,
    version: record.version,
  });
  if (claimed === 'other') return heldResult(held.id, false);
  return heldResult(held.id, true);
}

function isFinishedConversion(record: ConversionRecord): boolean {
  return record.state === 'abandoned' || record.state === 'superseded' || record.state === 'closed';
}

function adoptionWaiting(record: ConversionRecord, invoiceId: string): boolean {
  if (record.state !== 'succeeded' || record.material.mode !== 'adopt') return false;
  if (!record.firstInvoice) return true;
  return record.firstInvoice.id === invoiceId && record.firstInvoice.waitingForRelease;
}

function lineMismatch(invoice: Stripe.Invoice, record: ConversionRecord): string | undefined {
  if ((invoice.lines?.data?.length ?? 0) === 0) return undefined;
  return invoiceMismatch(invoice, record);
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
): Promise<boolean> {
  if (record.material.mode !== 'adopt' || isTaggedFirst(invoice, record)) return true;
  if (!record.stripeSubscriptionId) return false;
  const count = await unmarkedDraftCount(record.stripeSubscriptionId, record, deps);
  if (count > 1) {
    refuseConversion(
      'adopted_invoice_ambiguous',
      'The adopted subscription has more than one unmarked draft.',
    );
  }
  return count === 1;
}

async function alertHeldMismatch(
  record: ConversionRecord,
  invoiceId: string,
  mismatch: string,
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'hold_invoice';
  held: true;
  invoiceId: string;
  alert: string;
}> {
  await writeAudit(record, deps, {
    kind: 'hold',
    actorId: record.approverId ?? record.requesterId,
    at: deps.now.toISOString(),
    outcome: 'mismatch',
    attempt: record.attempt,
    operationId: `hold-${invoiceId}-${mismatch}`,
  });
  return { ok: true, action: 'hold_invoice', held: true, invoiceId, alert: mismatch };
}

async function recordUncollected(
  record: ConversionRecord,
  kind: 'unpaid' | 'uncertain',
  deps: ContractConversionDeps,
): Promise<void> {
  if (!record.firstInvoice) return;
  const invoice: StoredInvoice = {
    ...record.firstInvoice,
    waitingForRelease: true,
    paymentStatus: kind,
  };
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  await store.markReleasePayment({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice,
    version: record.version,
    keepOperation: kind === 'uncertain',
  });
  await writeAudit(record, deps, {
    kind: 'release',
    actorId: record.releasingBy ?? record.approverId ?? record.requesterId,
    at: deps.now.toISOString(),
    outcome: kind,
    attempt: record.attempt,
    operationId: record.releaseOperationId ?? `release-${kind}-${record.version}`,
  });
}

function releasedView(record: ConversionRecord): {
  ok: true;
  action: 'release';
  invoiceId: string;
  waitingForRelease: false;
} {
  if (!record.firstInvoice) {
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  }
  return {
    ok: true,
    action: 'release',
    invoiceId: record.firstInvoice.id,
    waitingForRelease: false,
  };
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
    waitingForRelease: true,
  };
}

function canBeFirstInvoice(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  if (isTaggedFirst(invoice, record)) return true;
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

function assertDraftHold(record: ConversionRecord, invoice: Stripe.Invoice): void {
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_draft', 'Only a draft invoice can be held.');
  }
  if (record.firstInvoice?.id === invoice.id && !record.firstInvoice.waitingForRelease) {
    refuseConversion('invoice_already_released', 'A released invoice is not put back on hold.');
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

async function writeAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  event: Pick<
    ConversionAudit,
    'kind' | 'actorId' | 'at' | 'outcome' | 'attempt' | 'operationId'
  > & {
    approverId?: string;
  },
): Promise<void> {
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    ...event,
  });
}
