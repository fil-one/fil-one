// Close a conversion that never wrote anything.
//
// The disposition tells the dashboard whether the failed row can be finished.
// This path only returns nothing_applied. cleaned_up is reserved for a close
// that undoes a write, which this conversion does not do.

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import {
  assertStoredTerminal,
  finishStoredTerminal,
} from './contract-conversion-record-terminal.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function closeContractConversion(
  input: { orgId: string; backendConversionId: string; actor: ContractActorInput },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'close';
  state: 'closed';
  disposition: 'nothing_applied' | 'cleaned_up';
  attempt: number;
}> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  if (record.state === 'closed') {
    await assertStoredTerminal(deps.dynamo, deps.billingTableName, record, 'close');
    return closedView(record);
  }
  const allowed = input.actor.id === record.requesterId || deps.allowlist.includes(input.actor.id);
  if (!allowed) {
    refuseConversion(
      'requester_not_allowed',
      'The actor cannot close this conversion.',
      record.attempt,
    );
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
      record.attempt,
    );
  }
  const closedAt = deps.now.toISOString();
  const operationId = `close-${record.conversionId}-${record.attempt}`;
  const finished = await finishStoredTerminal(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    from: record.state,
    state: 'closed',
    actorId: input.actor.id,
    at: closedAt,
    requireNothingWritten: true,
    closeDisposition: 'nothing_applied',
    audit: {
      orgId: record.orgId,
      conversionId: record.conversionId,
      previewHash: record.previewHash,
      requesterId: record.requesterId,
      kind: 'close',
      actorId: input.actor.id,
      at: closedAt,
      outcome: 'closed',
      attempt: record.attempt,
      operationId,
    },
  });
  if (!finished) {
    refuseConversion(
      'not_safe_to_close',
      'The conversion changed before it could be closed.',
      record.attempt,
    );
  }
  const stored = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  return closedView(stored ?? { ...record, state: 'closed', closeDisposition: 'nothing_applied' });
}

function closedView(record: {
  state: string;
  attempt: number;
  closeDisposition?: 'nothing_applied' | 'cleaned_up';
  anythingWritten?: boolean;
}): {
  ok: true;
  action: 'close';
  state: 'closed';
  disposition: 'nothing_applied' | 'cleaned_up';
  attempt: number;
} {
  const disposition =
    record.closeDisposition ?? (record.anythingWritten ? 'cleaned_up' : 'nothing_applied');
  return { ok: true, action: 'close', state: 'closed', disposition, attempt: record.attempt };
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
