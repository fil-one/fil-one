// Who will finish a conversion that has already written.

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  conversionStore,
  type ConversionAudit,
  type ConversionRecord,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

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
