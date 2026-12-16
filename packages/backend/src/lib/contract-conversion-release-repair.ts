// A rejected or released conversion writes its audit again when the record
// already shows that outcome. The record write and the audit can then be retried.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function repairRejected(
  record: ConversionRecord,
  actorId: string,
  deps: ContractConversionDeps,
): Promise<{ ok: true; action: 'reject'; invoiceId: string }> {
  const mismatch = record.invoiceMismatch;
  if (!mismatch) {
    refuseConversion('invoice_not_held', 'This conversion has no held invoice to reject.');
  }
  await writeRejectedAudit(record, actorId, mismatch.invoiceId, deps);
  return { ok: true, action: 'reject', invoiceId: mismatch.invoiceId };
}

export async function writeRejectedAudit(
  record: ConversionRecord,
  actorId: string,
  invoiceId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  await writeAudit(record, deps, {
    kind: 'release',
    actorId: record.rejectedBy ?? actorId,
    at: record.rejectedAt ?? deps.now.toISOString(),
    outcome: 'rejected',
    attempt: record.attempt,
    operationId: record.rejectOperationId ?? `reject-${invoiceId}`,
  });
}

export function isClearFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'releaseClaimClearFailed' in error &&
    error.releaseClaimClearFailed === true
  );
}

export async function repairReleaseAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (!fresh?.releasedAt || !fresh.releaseOperationId || !fresh.releasedBy) return;
  await writeAudit(fresh, deps, {
    kind: 'release',
    actorId: fresh.releasedBy,
    at: fresh.releasedAt,
    outcome: 'released',
    attempt: fresh.attempt,
    operationId: fresh.releaseOperationId,
  });
}

async function writeAudit(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  event: {
    kind: 'release';
    actorId: string;
    at: string;
    outcome: string;
    attempt: number;
    operationId: string;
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
