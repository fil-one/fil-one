// Apply, status, release, and close.
//
// Apply refuses before any write when the switch is off, the approval is
// weak, the stored preview does not match, or the billing row or Stripe has
// moved since that preview. A card added for a held preview is not that
// movement: apply reads the live default card on its own. The snapshot
// compared here is the one preview stored, never a copy the client sends back.
//
// The first invoice is released here too. This function is the only writer
// to Stripe for a conversion, including that release. A daily reminder that a
// draft is still waiting is not built; status reports waitingForRelease.

import type Stripe from 'stripe';

import { assertUsableDefaultCard } from './contract-card-guard.ts';
import { cardSetupLink } from './contract-card-setup-token.ts';
import { ContractBillingWriteUnknown } from './contract-conversion-commit.ts';
import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { loadOrg } from './contract-conversion-load.ts';
import { sameSnapshotIgnoringCard, snapshotExpectedNow } from './contract-conversion-material.ts';
import { collectInvoiceForRelease } from './contract-conversion-release.ts';
import { ensureContractPrices } from './contract-conversion-prices.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import {
  ADOPT_STEPS,
  CREATE_STEPS,
  isCustomerVisibleStep,
  runConversionStep,
} from './contract-conversion-steps.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

export interface ApplyInput {
  orgId: string;
  backendConversionId: string;
  backendPreviewHash: string;
  requester: ContractActorInput;
  approver: ContractActorInput;
  attempt: number;
}

export interface ApplySuccess {
  ok: true;
  action: 'apply';
  backendConversionId: string;
  attempt: number;
  stripeSubscriptionId: string;
  completedSteps: string[];
  firstInvoice: StoredInvoice | null;
  wouldMeter: boolean;
  meterSkipReason: string | null;
  heldForCard: false;
}

export interface ConversionFailure {
  ok: false;
  code: string;
  message: string;
  step?: string;
  attempt?: number;
  anythingWritten?: boolean;
  safeToClose?: boolean;
}

export async function applyContractConversion(
  input: ApplyInput,
  deps: ContractConversionDeps,
): Promise<ApplySuccess | ConversionFailure> {
  if (!deps.applyEnabled)
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  assertApproval(input, record, deps);
  assertPreview(record, input, deps);
  assertAnchorStillAhead(record, deps);
  const decision = attemptDecision(record, input.attempt);
  if (decision === 'stale')
    refuseConversion('stale_attempt', 'That attempt does not match this conversion.');
  if (decision === 'replay-success') return applyView(record);
  if (decision === 'replay-failure') return failureView(record);
  await assertUnchanged(record, deps);
  if (record.material.mode === 'create' && !record.completedSteps.includes('create_subscription')) {
    await ensureContractPrices(record, deps);
  }
  await assertUsableDefaultCard(record, deps);
  const claimed = await conversionStore(deps.dynamo, deps.billingTableName).claim({
    orgId: input.orgId,
    conversionId: input.backendConversionId,
    attempt: input.attempt,
    approverId: input.approver.id,
    now: deps.now,
  });
  if (!claimed)
    refuseConversion(
      'conversion_in_progress',
      'Another apply is already running for this conversion.',
    );
  record.state = 'applying';
  record.attempt = input.attempt;
  record.approverId = input.approver.id;
  record.applyExpiresAt = new Date(deps.now.getTime() + 2 * 60 * 1000).toISOString();
  return runSteps(record, deps);
}

function assertApproval(
  input: ApplyInput,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): void {
  if (input.requester.id !== record.requesterId) {
    refuseConversion(
      'requester_mismatch',
      'The requester is not the person who stored this preview.',
    );
  }
  if (input.requester.id === input.approver.id) {
    refuseConversion(
      'approver_is_requester',
      'The approver has to be a different person from the requester.',
    );
  }
  if (!deps.allowlist.includes(input.requester.id)) {
    refuseConversion('requester_not_allowed', 'The requester is not on the conversion allowlist.');
  }
  if (!deps.approverAllowlist.includes(input.approver.id)) {
    refuseConversion('approver_not_allowed', 'The approver is not on the approver list.');
  }
}

function assertPreview(
  record: ConversionRecord,
  input: ApplyInput,
  deps: ContractConversionDeps,
): void {
  if (record.previewHash !== input.backendPreviewHash) {
    refuseConversion(
      'preview_hash_mismatch',
      'The approved hash does not match the stored preview.',
    );
  }
  const firstClaim = record.state === 'previewed' && record.completedSteps.length === 0;
  if (firstClaim && record.previewExpiresAt <= deps.now.toISOString()) {
    refuseConversion('preview_expired', 'The stored preview has expired.');
  }
}

function assertAnchorStillAhead(record: ConversionRecord, deps: ContractConversionDeps): void {
  const subscriptionReady =
    record.completedSteps.includes('create_subscription') ||
    record.completedSteps.includes('adopt_verify');
  if (subscriptionReady) return;
  if (record.material.anchorAt < deps.now.toISOString()) {
    refuseConversion(
      'anchor_passed',
      'The stored billing anchor has passed. Preview again before applying.',
    );
  }
}

async function assertUnchanged(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const loaded = await loadOrg(record.orgId, deps);
  const expected = snapshotExpectedNow(
    record.material,
    record.completedSteps,
    record.stripeSubscriptionId,
    loaded.snapshot,
  );
  if (!sameSnapshotIgnoringCard(loaded.snapshot, expected)) {
    refuseConversion('preview_drift', 'Stripe or the billing row changed after the preview.');
  }
}

function attemptDecision(
  record: ConversionRecord,
  attempt: number,
): 'run' | 'replay-success' | 'replay-failure' | 'stale' {
  if (!Number.isInteger(attempt) || attempt < 1) return 'stale';
  if (record.state === 'succeeded' && attempt === record.attempt) return 'replay-success';
  if (record.state === 'failed' && attempt === record.attempt) return 'replay-failure';
  if (record.state === 'previewed' && attempt === 1) return 'run';
  if (record.state === 'applying' && attempt === record.attempt) return 'run';
  if (record.state === 'failed' && attempt === record.attempt + 1) return 'run';
  return 'stale';
}

async function runSteps(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<ApplySuccess | ConversionFailure> {
  const steps = record.material.mode === 'create' ? CREATE_STEPS : ADOPT_STEPS;
  for (const step of steps) {
    if (record.completedSteps.includes(step)) continue;
    const stopped = await advanceStep(record, step, deps);
    if (stopped) return stopped;
  }
  record.state = 'succeeded';
  record.safeToClose = false;
  if (!(await persist(record, deps))) return uncertain(record, 'succeeded');
  return applyView(record);
}

async function advanceStep(
  record: ConversionRecord,
  step: string,
  deps: ContractConversionDeps,
): Promise<ConversionFailure | undefined> {
  if (record.completedSteps.length > 0) await assertUnchanged(record, deps);
  if (deps.failAtStep === step) {
    return failStep(
      record,
      step,
      new ContractConversionRefused('step_failed', `Injected failure at ${step}.`),
      deps,
    );
  }
  try {
    await runConversionStep(step, record, deps);
  } catch (error) {
    return failStep(record, step, error, deps);
  }
  record.completedSteps = [...record.completedSteps, step];
  if (isCustomerVisibleStep(step)) record.anythingWritten = true;
  record.safeToClose = !record.anythingWritten && !record.outcomeUncertain;
  if (!(await persist(record, deps))) return uncertain(record, step);
  return undefined;
}

async function failStep(
  record: ConversionRecord,
  step: string,
  error: unknown,
  deps: ContractConversionDeps,
): Promise<ConversionFailure> {
  const refused = error instanceof ContractConversionRefused;
  if (!refused) {
    record.anythingWritten = true;
    record.outcomeUncertain = true;
  }
  record.state = 'failed';
  record.lastFailedStep = step;
  record.lastErrorCode = refused
    ? error.code
    : error instanceof ContractBillingWriteUnknown
      ? 'outcome_unknown'
      : 'outcome_uncertain';
  record.lastErrorMessage = refused
    ? error.message
    : 'The step failed and its outcome is uncertain.';
  record.safeToClose = !record.anythingWritten && !record.outcomeUncertain;
  await persist(record, deps);
  return failureView(record);
}

function failureView(record: ConversionRecord): ConversionFailure {
  return {
    ok: false,
    code: record.lastErrorCode ?? 'outcome_uncertain',
    message: record.lastErrorMessage ?? 'The conversion failed.',
    step: record.lastFailedStep,
    attempt: record.attempt,
    anythingWritten: record.anythingWritten,
    safeToClose: record.safeToClose,
  };
}

function uncertain(record: ConversionRecord, step: string): ConversionFailure {
  return {
    ok: false,
    code: 'outcome_uncertain',
    message: 'The step succeeded but the conversion record could not be saved.',
    step,
    attempt: record.attempt,
    anythingWritten: true,
    safeToClose: false,
  };
}

async function persist(record: ConversionRecord, deps: ContractConversionDeps): Promise<boolean> {
  try {
    await conversionStore(deps.dynamo, deps.billingTableName).save(record);
    return true;
  } catch {
    return false;
  }
}

function applyView(record: ConversionRecord): ApplySuccess {
  if (!record.stripeSubscriptionId) {
    refuseConversion(
      'subscription_missing',
      'The conversion finished without a contract subscription.',
    );
  }
  return {
    ok: true,
    action: 'apply',
    backendConversionId: record.conversionId,
    attempt: record.attempt,
    stripeSubscriptionId: record.stripeSubscriptionId,
    completedSteps: record.completedSteps,
    firstInvoice: record.firstInvoice ?? null,
    wouldMeter: record.wouldMeter === true,
    meterSkipReason: record.meterSkipReason ?? null,
    heldForCard: false,
  };
}

export interface StatusSuccess {
  ok: true;
  action: 'status';
  state: ConversionRecord['state'];
  attempt: number;
  completedSteps: string[];
  lastFailedStep: string | null;
  anythingWritten: boolean;
  safeToClose: boolean;
  outcomeUncertain: boolean;
  stripeSubscriptionId: string | null;
  heldForCard: boolean;
  cardReady: boolean;
  cardSetupUrl: string | null;
  firstInvoice: StoredInvoice | null;
}

export async function statusContractConversion(
  input: { orgId: string; backendConversionId: string },
  deps: ContractConversionDeps,
): Promise<StatusSuccess> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  return {
    ok: true,
    action: 'status',
    state: record.state,
    attempt: record.attempt,
    completedSteps: record.completedSteps,
    lastFailedStep: record.lastFailedStep ?? null,
    anythingWritten: record.anythingWritten,
    safeToClose: record.safeToClose,
    outcomeUncertain: record.outcomeUncertain,
    stripeSubscriptionId: record.stripeSubscriptionId ?? null,
    heldForCard: record.material.card.held && !record.cardPaymentMethodId,
    cardReady: Boolean(record.cardPaymentMethodId),
    cardSetupUrl: cardSetupLink({
      secret: deps.cardSetupTokenSecret,
      baseUrl: deps.cardSetupBaseUrl,
      enabled: deps.cardConversionEnabled,
      record,
      now: deps.now,
    }),
    firstInvoice: record.firstInvoice ?? null,
  };
}

export async function releaseFirstInvoice(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'release'; invoiceId: string; waitingForRelease: false }> {
  if (!deps.applyEnabled)
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (
    record.material.terms.collectionMethod === 'charge_automatically' &&
    !deps.cardConversionEnabled
  ) {
    refuseConversion(
      'card_conversion_unproven',
      'Card contracts stay off until the first-invoice hold is proven.',
    );
  }
  if (!record.firstInvoice)
    refuseConversion('invoice_not_held', 'This conversion has no held first invoice.');
  const invoice = await collectInvoiceForRelease(record, deps);
  const releasedAt = deps.now.toISOString();
  record.firstInvoice = {
    ...record.firstInvoice,
    waitingForRelease: false,
    paymentStatus: invoice.status ?? undefined,
    ...(record.material.terms.collectionMethod === 'send_invoice' ? { sentAt: releasedAt } : {}),
    releasedBy: input.actor.id,
    releasedAt,
  };
  record.releasedBy = input.actor.id;
  record.releasedAt = releasedAt;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  await store.recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'release',
    actorId: input.actor.id,
    at: releasedAt,
    previewHash: record.previewHash,
  });
  await store.save(record);
  return {
    ok: true,
    action: 'release',
    invoiceId: record.firstInvoice.id,
    waitingForRelease: false,
  };
}

export async function closeContractConversion(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'close'; state: 'closed' }> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  const allowed = input.actor.id === record.requesterId || deps.allowlist.includes(input.actor.id);
  if (!allowed)
    refuseConversion('requester_not_allowed', 'The actor cannot close this conversion.');
  if (!record.safeToClose || record.anythingWritten || record.outcomeUncertain) {
    refuseConversion(
      'not_safe_to_close',
      'Something was written, so this conversion cannot be closed.',
    );
  }
  const closedAt = deps.now.toISOString();
  record.state = 'closed';
  record.closedBy = input.actor.id;
  record.closedAt = closedAt;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  await store.recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'close',
    actorId: input.actor.id,
    at: closedAt,
    previewHash: record.previewHash,
  });
  await store.save(record);
  await store.release(record.orgId);
  return { ok: true, action: 'close', state: 'closed' };
}

export async function holdContractInvoice(
  input: { orgId: string; backendConversionId: string; invoiceId: string },
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'hold_invoice'; held: boolean; invoiceId: string }> {
  if (!deps.applyEnabled)
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  const invoice = await deps.stripe.invoices.retrieve(input.invoiceId);
  assertHoldableInvoice(record, invoice);
  const later = record.firstInvoice !== undefined && record.firstInvoice.id !== invoice.id;
  const updated = await deps.stripe.invoices.update(invoice.id, { auto_advance: false });
  if (later) {
    return { ok: true, action: 'hold_invoice', held: true, invoiceId: updated.id };
  }
  record.firstInvoice = {
    id: updated.id,
    amountCents: String(updated.amount_due ?? 0),
    currency: updated.currency ?? record.material.terms.currency,
    dueDate: updated.due_date ? new Date(updated.due_date * 1000).toISOString() : null,
    lines: (updated.lines?.data ?? []).map((line) => ({
      description: line.description ?? '',
      amountCents: String(line.amount ?? 0),
    })),
    waitingForRelease: true,
  };
  await conversionStore(deps.dynamo, deps.billingTableName).save(record);
  return { ok: true, action: 'hold_invoice', held: true, invoiceId: updated.id };
}

function assertHoldableInvoice(record: ConversionRecord, invoice: Stripe.Invoice): void {
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('wrong_customer', 'The invoice belongs to a different customer.');
  }
  const subscription = invoiceSubscriptionId(invoice);
  if (!record.stripeSubscriptionId || subscription !== record.stripeSubscriptionId) {
    refuseConversion('invoice_not_held', "The invoice is not on this conversion's subscription.");
  }
  if (invoice.status !== 'draft') {
    refuseConversion('invoice_not_draft', 'Only a draft invoice can be held.');
  }
  if (
    record.firstInvoice &&
    record.firstInvoice.id === invoice.id &&
    !record.firstInvoice.waitingForRelease
  ) {
    refuseConversion('invoice_already_released', 'A released invoice is not put back on hold.');
  }
  const marked = invoice.metadata?.filone_conversion_id;
  if (marked && marked !== record.conversionId) {
    refuseConversion('invoice_not_held', 'The invoice belongs to a different conversion.');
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
