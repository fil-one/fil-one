// Apply. Status, release, close, hold, and handoff live next to this file.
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

import { assertUsableDefaultCard } from './contract-card-guard.ts';
import { ContractBillingWriteUnknown } from './contract-conversion-commit.ts';
import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { closeContractConversion } from './contract-conversion-close.ts';
import {
  handoffContractConversion,
  holdContractInvoice,
  releaseFirstInvoice,
} from './contract-conversion-followup.ts';
import { loadOrg } from './contract-conversion-load.ts';
import {
  driftCandidates,
  expectedOldPlan,
  sameSnapshotIgnoringCard,
} from './contract-conversion-material.ts';
import { ensureContractPrices } from './contract-conversion-prices.ts';
import { failExpiredApplying } from './contract-conversion-record-expire.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import {
  ADOPT_STEPS,
  CREATE_STEPS,
  findConversionSubscription,
  isCustomerVisibleStep,
  runConversionStep,
} from './contract-conversion-steps.ts';

export {
  closeContractConversion,
  handoffContractConversion,
  holdContractInvoice,
  releaseFirstInvoice,
};
import {
  ContractConversionRefused,
  isCompAllowlisted,
  refuseConversion,
} from './contract-conversion-terms.ts';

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
  reasons?: { code: string; message: string }[];
}

export async function applyContractConversion(
  input: ApplyInput,
  deps: ContractConversionDeps,
): Promise<ApplySuccess | ConversionFailure> {
  if (!deps.applyEnabled)
    refuseConversion('apply_disabled', 'Contract conversion apply is switched off.');
  let record = await requireRecord(input.orgId, input.backendConversionId, deps);
  assertApproval(input, record, deps);
  assertPreview(record, input, deps);
  assertCompStillAllowed(record, deps);
  assertCardSwitch(record, deps);
  record = await expireStuckApply(record, input.attempt, deps);
  const decision = attemptDecision(record, input.attempt);
  if (decision === 'stale')
    refuseConversion('stale_attempt', 'That attempt does not match this conversion.');
  if (decision === 'replay-success') return applyView(record);
  if (decision === 'replay-failure') return failureView(record);
  await reconcileCreatedSubscription(record, deps);
  assertAnchorStillAhead(record, deps);
  await assertUnchanged(record, deps);
  if (record.material.mode === 'create' && !record.completedSteps.includes('create_subscription')) {
    await ensureContractPrices(record, deps);
  }
  await assertUsableDefaultCard(record, deps);
  const reclaimingExpired = sameAttemptExpired(record, input.attempt, deps.now);
  const claimed = await conversionStore(deps.dynamo, deps.billingTableName).claim({
    orgId: input.orgId,
    conversionId: input.backendConversionId,
    attempt: input.attempt,
    approverId: input.approver.id,
    now: deps.now,
    version: record.version,
    previewHash: record.previewHash,
    ...(reclaimingExpired ? { markUncertain: true } : {}),
  });
  if (!claimed)
    refuseConversion(
      'conversion_in_progress',
      'Another apply is already running for this conversion.',
    );
  record.state = 'applying';
  record.attempt = input.attempt;
  record.approverId = input.approver.id;
  record.version += 1;
  record.applyExpiresAt = new Date(deps.now.getTime() + 2 * 60 * 1000).toISOString();
  if (reclaimingExpired) {
    record.outcomeUncertain = true;
    record.safeToClose = false;
  }
  return runSteps(record, deps);
}

function cancelInstant(cancelAt: number | null | undefined): string | null {
  if (!cancelAt) return null;
  return new Date(cancelAt * 1000).toISOString();
}

function sameAttemptExpired(record: ConversionRecord, attempt: number, now: Date): boolean {
  return (
    record.state === 'applying' &&
    attempt === record.attempt &&
    record.applyExpiresAt !== undefined &&
    record.applyExpiresAt < now.toISOString()
  );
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

function assertCompStillAllowed(record: ConversionRecord, deps: ContractConversionDeps): void {
  if (record.material.extras.firstPeriod !== 'comp') return;
  if (
    isCompAllowlisted(deps.compAllowlist, record.orgId, record.material.terms.stripeSubscriptionId)
  ) {
    return;
  }
  refuseConversion('comp_not_allowed', 'The org is not on the comp allowlist.');
}

function assertCardSwitch(record: ConversionRecord, deps: ContractConversionDeps): void {
  if (record.material.terms.collectionMethod !== 'charge_automatically') return;
  if (deps.cardConversionEnabled) return;
  refuseConversion(
    'card_conversion_unproven',
    'Card contracts stay off until the first-invoice hold is proven. It was not switched to an emailed invoice.',
  );
}

function assertAnchorStillAhead(record: ConversionRecord, deps: ContractConversionDeps): void {
  const subscriptionReady =
    record.completedSteps.includes('create_subscription') ||
    record.completedSteps.includes('adopt_verify') ||
    Boolean(record.stripeSubscriptionId);
  if (subscriptionReady) return;
  const now = deps.clock?.() ?? deps.now;
  // The exact anchor instant is still the full-period boundary. It has passed
  // only when the clock is later than that instant.
  if (Date.parse(record.material.anchorAt) < now.getTime()) {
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
  const recovering =
    record.state !== 'previewed' || record.completedSteps.length > 0 || record.anythingWritten;
  const candidates = driftCandidates({
    material: record.material,
    completedSteps: record.completedSteps,
    stripeSubscriptionId: record.stripeSubscriptionId,
    loaded: loaded.snapshot,
    recovering,
  });
  if (!candidates.some((candidate) => sameSnapshotIgnoringCard(loaded.snapshot, candidate))) {
    refuseConversion('preview_drift', 'Stripe or the billing row changed after the preview.');
  }
  await assertOldPlan(record, deps);
}

async function assertOldPlan(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const expected = expectedOldPlan(record.material, record.completedSteps);
  if (!expected || expected.subscriptionId === record.stripeSubscriptionId) return;
  const current = await deps.stripe.subscriptions.retrieve(expected.subscriptionId);
  const ended = current.status === 'canceled' || current.status === 'incomplete_expired';
  if (expected.ended) {
    if (!ended) {
      refuseConversion('preview_drift', 'The old subscription was not closed out.');
    }
    return;
  }
  if (ended) return;
  const liveCancel = cancelInstant(current.cancel_at);
  if (liveCancel !== record.material.tax.stored.cancelAt) {
    refuseConversion(
      'preview_drift',
      'The stored subscription cancel date changed after the preview.',
    );
  }
  if (current.metadata?.billing_mode === 'contract') {
    refuseConversion(
      'contract_subscription_protected',
      'The old subscription is already a contract. It was not canceled or changed.',
    );
  }
  if (expected.status && current.status !== expected.status) {
    refuseConversion('preview_drift', 'The old subscription changed after the preview.');
  }
}

async function reconcileCreatedSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (
    record.completedSteps.includes('create_subscription') ||
    record.completedSteps.includes('adopt_verify') ||
    record.stripeSubscriptionId
  ) {
    return;
  }
  const found = await findConversionSubscription(record, deps);
  if (found) record.stripeSubscriptionId = found.id;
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
  record.outcomeUncertain = false;
  delete record.lastFailedStep;
  delete record.lastErrorCode;
  delete record.lastErrorMessage;
  await recordApplyAudit(record, deps, 'succeeded');
  if (!(await persist(record, deps))) return uncertain(record, 'succeeded');
  await conversionStore(deps.dynamo, deps.billingTableName).release(
    record.orgId,
    record.conversionId,
  );
  return applyView(record);
}

async function advanceStep(
  record: ConversionRecord,
  step: string,
  deps: ContractConversionDeps,
): Promise<ConversionFailure | undefined> {
  if (deps.failAtStep === step) {
    return failStep(
      record,
      step,
      new ContractConversionRefused('step_failed', `Injected failure at ${step}.`),
      deps,
    );
  }
  try {
    if (record.completedSteps.length > 0) await assertUnchanged(record, deps);
    if (deps.failGenericAtStep === step) {
      throw new Error(`Injected failure at ${step}.`);
    }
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
  if (!refused && isCustomerVisibleStep(step)) {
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
  await recordApplyAudit(record, deps, record.lastErrorCode ?? 'failed');
  await persist(record, deps);
  return failureView(record);
}

async function recordApplyAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  outcome: string,
): Promise<void> {
  const approverId = record.approverId;
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'apply',
    actorId: approverId ?? record.requesterId,
    at: deps.now.toISOString(),
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    ...(approverId ? { approverId } : {}),
    attempt: record.attempt,
    outcome,
  });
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
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  try {
    await store.save(record);
    return true;
  } catch (error) {
    if (!isConditional(error)) return false;
    return retrySave(record, deps);
  }
}

async function retrySave(record: ConversionRecord, deps: ContractConversionDeps): Promise<boolean> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (!fresh || (fresh.state !== 'applying' && fresh.state !== record.state)) return false;
  record.version = fresh.version;
  record.cardPaymentMethodId = fresh.cardPaymentMethodId;
  record.cardSetupSessionId = fresh.cardSetupSessionId;
  record.cardSetupSessionIds = fresh.cardSetupSessionIds;
  if (fresh.draftInvoiceId && fresh.draftInvoiceId !== record.draftInvoiceId) {
    record.draftInvoiceId = fresh.draftInvoiceId;
  }
  if (fresh.firstInvoice) record.firstInvoice = fresh.firstInvoice;
  if (fresh.holdSnapshot) record.holdSnapshot = fresh.holdSnapshot;
  if (fresh.invoiceHeld !== undefined) record.invoiceHeld = fresh.invoiceHeld;
  if (fresh.invoiceHeld === true) record.awaitingCycle = fresh.awaitingCycle === true;
  if (fresh.otherInvoiceId) record.otherInvoiceId = fresh.otherInvoiceId;
  try {
    await conversionStore(deps.dynamo, deps.billingTableName).save(record);
    return true;
  } catch {
    return false;
  }
}

async function expireStuckApply(
  record: ConversionRecord,
  attempt: number,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  if (!isExpiredApply(record, attempt, deps.now)) return record;
  const failed = await failExpiredApplying(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    attempt: record.attempt,
    version: record.version,
    now: deps.now.toISOString(),
  });
  if (!failed) {
    refuseConversion(
      'conversion_in_progress',
      'Another apply is already running for this conversion.',
    );
  }
  return requireRecord(record.orgId, record.conversionId, deps);
}

function isExpiredApply(record: ConversionRecord, attempt: number, now: Date): boolean {
  if (record.state !== 'applying' || attempt !== record.attempt + 1) return false;
  return record.applyExpiresAt !== undefined && record.applyExpiresAt < now.toISOString();
}

function isConditional(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConditionalCheckFailedException'
  );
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
