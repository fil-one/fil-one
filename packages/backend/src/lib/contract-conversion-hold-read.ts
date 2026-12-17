// The stored first invoice and the mismatch alert written after a hold.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  holdReadBack,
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
import { refuseConversion } from './contract-conversion-terms.ts';

type HoldInvoiceResult = {
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
};

export async function requireHoldRecord(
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

export function storedFirstInvoice(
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

/** A changed hold whose amount still matches still needs a person to review it. */
export async function noteChangedHoldReview(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.invoiceMismatch) return;
  const lines = await loadInvoiceLines(invoice, deps);
  if (invoiceMismatch(invoice, record, lines)) return;
  const confirmed = record.holdSnapshot?.snapshotDigest;
  const fresh = holdReadBack(invoice, lines).snapshotDigest;
  if (!confirmed || fresh === confirmed) return;
  const state = pendingMismatchState(invoice, record, lines, 'changed');
  const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: record.version,
  });
  if (!noted) {
    const kept = await conversionStore(deps.dynamo, deps.billingTableName).get(
      record.orgId,
      record.conversionId,
    );
    const stored = kept?.invoiceMismatch;
    if (stored?.reason === 'changed' && stored.snapshotDigest === state.snapshotDigest) {
      record.invoiceMismatch = stored;
      return;
    }
    throw new Error('first_invoice_not_held');
  }
  record.invoiceMismatch = state;
  record.version += 1;
}

export async function alertHeldMismatch(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  mismatch: string,
  deps: ContractConversionDeps,
): Promise<HoldInvoiceResult> {
  const lines = await loadInvoiceLines(invoice, deps);
  const state = pendingMismatchState(invoice, record, lines, mismatch);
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
    operationId: `hold-${invoice.id}-${mismatch}-${state.snapshotDigest ?? ''}`,
  });
  return { ok: true, action: 'hold_invoice', held: true, invoiceId: invoice.id, alert: mismatch };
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
