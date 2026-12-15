// An approver finishes a failed conversion that cannot be applied again.
//
// The live billing row and subscription have to match what the approver
// read. Abandon and supersede both free the lease. A new preview can start
// after either one. Nothing already written is undone.

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { readBilling } from './contract-conversion-recover.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { finishStoredTerminal } from './contract-conversion-record-terminal.ts';
import { findConversionSubscription } from './contract-conversion-steps.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function resolveContractConversion(
  input: {
    orgId: string;
    backendConversionId: string;
    actor: ContractActorInput;
    disposition: 'abandon' | 'supersede';
    liveSubscriptionId: string | null;
    liveBillingMode: string | null;
  },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'resolve';
  state: 'abandoned' | 'superseded';
  stripeSubscriptionId: string | null;
}> {
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (record.state === 'applying') {
    refuseConversion(
      'conversion_in_progress',
      'Apply is still running. Resolve it after it stops.',
    );
  }
  if (record.state !== 'failed') {
    refuseConversion('resolve_not_failed', 'Only a failed conversion can be resolved.');
  }
  await assertLiveState(record, input, deps);
  const state = input.disposition === 'abandon' ? 'abandoned' : 'superseded';
  const finished = await finishStoredTerminal(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    from: 'failed',
    state,
    actorId: input.actor.id,
    at: deps.now.toISOString(),
    requireNothingWritten: false,
  });
  if (!finished) {
    refuseConversion('resolve_conflict', 'The conversion changed before it could be resolved.');
  }
  return {
    ok: true,
    action: 'resolve',
    state,
    stripeSubscriptionId: record.stripeSubscriptionId ?? null,
  };
}

async function assertLiveState(
  record: ConversionRecord,
  input: { liveSubscriptionId: string | null; liveBillingMode: string | null },
  deps: ContractConversionDeps,
): Promise<void> {
  const row = await readBilling(record.orgId, deps);
  const mode = row?.billingMode ?? null;
  if (mode !== input.liveBillingMode) {
    refuseConversion(
      'live_state_mismatch',
      'The billing row is not the one the approver verified.',
    );
  }
  const subscriptionId = await liveSubscriptionId(record, deps);
  if (subscriptionId !== input.liveSubscriptionId) {
    refuseConversion(
      'live_state_mismatch',
      'The contract subscription is not the one the approver verified.',
    );
  }
}

async function liveSubscriptionId(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<string | null> {
  if (record.stripeSubscriptionId) return record.stripeSubscriptionId;
  const found = await findConversionSubscription(record, deps);
  return found?.id ?? null;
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
