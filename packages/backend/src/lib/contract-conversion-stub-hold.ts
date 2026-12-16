// The stub hold is confirmed after the fee line, from a fresh read of the draft.
//
// A worker that claims the invoice while the line is added keeps that claim.
// A lost fee-item or mismatch write is tried once, then refused if a different
// value is already stored.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { readBackCanBeConfirmed } from './contract-conversion-hold-recover.ts';
import { sameHoldEvidence } from './contract-conversion-hold-snapshot.ts';
import {
  holdReadBack,
  loadInvoiceLines,
  stripeReadAt,
} from './contract-conversion-invoice-match.ts';
import { samePendingMismatch } from './contract-conversion-mismatch-equal.ts';
import {
  conversionStore,
  type ConversionRecord,
  type HoldReadBack,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function confirmStubHold(
  input: {
    invoice: Stripe.Invoice;
    beforeLines: Stripe.InvoiceLineItem[];
    record: ConversionRecord;
    deps: ContractConversionDeps;
  },
  buildStored: (invoice: Stripe.Invoice, lines: Stripe.InvoiceLineItem[]) => StoredInvoice,
): Promise<StoredInvoice> {
  const { invoice, beforeLines, record, deps } = input;
  const read = await deps.stripe.invoices.retrieve(invoice.id);
  const readAt = stripeReadAt(deps);
  const lines = await loadInvoiceLines(read, deps);
  // The caller already loaded every page. The embedded page is not the before list.
  if (
    !readBackCanBeConfirmed({
      record,
      before: invoice,
      beforeLines,
      after: read,
      afterLines: lines,
    })
  ) {
    refuseConversion('invoice_not_held', 'The first invoice draft is not held.');
  }
  const snapshot = { ...holdReadBack(read, lines), readAt };
  const claimed = { ...buildStored(read, lines), waitingForRelease: false };
  const adopted = await adoptExistingInvoice({ record, read, stored: claimed, snapshot, deps });
  if (adopted) return adopted;
  const stored = { ...claimed, waitingForRelease: true };
  return confirmSnapshot({
    record,
    read,
    stored,
    snapshot,
    deps,
  });
}

export async function rememberFeeItem(
  record: ConversionRecord,
  itemId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const saved = await store.rememberFeeItem({
    orgId: record.orgId,
    conversionId: record.conversionId,
    itemId,
    version: record.version,
  });
  if (saved) {
    record.version += 1;
    return;
  }
  const fresh = await store.get(record.orgId, record.conversionId);
  if (fresh?.feeInvoiceItemId === itemId) {
    record.version = fresh.version;
    record.feeInvoiceItemId = itemId;
    return;
  }
  await retryFeeItem(record, itemId, fresh, deps);
}

export async function retryNotedMismatch(
  record: ConversionRecord,
  state: NonNullable<ConversionRecord['invoiceMismatch']>,
  deps: ContractConversionDeps,
): Promise<void> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const fresh = await store.get(record.orgId, record.conversionId);
  if (fresh && sameMismatch(fresh.invoiceMismatch, state)) {
    record.version = fresh.version;
    record.invoiceMismatch = fresh.invoiceMismatch;
    return;
  }
  if (fresh?.invoiceMismatch && !sameMismatch(fresh.invoiceMismatch, state)) {
    refuseConversion('invoice_not_held', 'The invoice review could not be stored.');
  }
  if (!fresh) refuseConversion('invoice_not_held', 'The invoice review could not be stored.');
  const retried = await store.noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: fresh.version,
  });
  const again = await store.get(record.orgId, record.conversionId);
  if (!retried && !sameMismatch(again?.invoiceMismatch, state)) {
    refuseConversion('invoice_not_held', 'The invoice review could not be stored.');
  }
  if (again) {
    record.version = again.version;
    record.invoiceMismatch = again.invoiceMismatch;
  }
}

async function adoptExistingInvoice(input: {
  record: ConversionRecord;
  read: Stripe.Invoice;
  stored: StoredInvoice;
  snapshot: HoldReadBack;
  deps: ContractConversionDeps;
}): Promise<StoredInvoice | undefined> {
  const { record, read, stored, snapshot, deps } = input;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  if (record.firstInvoice?.id && record.firstInvoice.id !== read.id) {
    refuseConversion(
      'invoice_not_held',
      'A different invoice is already stored for this conversion.',
    );
  }
  if (record.firstInvoice) {
    record.firstInvoice = stored;
    return undefined;
  }
  const claimed = await store.claimFirstInvoice({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: stored,
    invoiceId: read.id,
    version: record.version,
  });
  if (claimed === 'other') return winnerInvoice(record, stored, snapshot, deps);
  if (claimed === 'claimed') record.version += 1;
  if (claimed === 'same') await copyVersion(record, deps);
  record.firstInvoice = stored;
  return undefined;
}

async function winnerInvoice(
  record: ConversionRecord,
  confirming: StoredInvoice,
  snapshot: HoldReadBack,
  deps: ContractConversionDeps,
): Promise<StoredInvoice> {
  const winner = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (!winner?.firstInvoice || winner.invoiceHeld !== true) {
    refuseConversion(
      'invoice_not_held',
      'A different invoice is already stored for this conversion.',
    );
  }
  if (winner.firstInvoice.id !== confirming.id) {
    refuseConversion(
      'invoice_not_held',
      'A different invoice is already stored for this conversion.',
    );
  }
  if (!sameHoldEvidence(winner, confirming, snapshot)) {
    refuseConversion('invoice_not_held', 'The stored invoice hold is not confirmed.');
  }
  record.version = winner.version;
  record.firstInvoice = winner.firstInvoice;
  record.invoiceHeld = winner.invoiceHeld;
  record.holdSnapshot = winner.holdSnapshot;
  record.awaitingCycle = false;
  return winner.firstInvoice;
}

async function confirmSnapshot(input: {
  record: ConversionRecord;
  read: Stripe.Invoice;
  stored: StoredInvoice;
  snapshot: HoldReadBack;
  deps: ContractConversionDeps;
}): Promise<StoredInvoice> {
  const { record, read, stored, snapshot, deps } = input;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  let confirmed = await store.confirmHold({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: stored,
    holdSnapshot: snapshot,
    version: record.version,
  });
  if (!confirmed) confirmed = await retryConfirm({ record, read, stored, snapshot, deps });
  const fresh = await store.get(record.orgId, record.conversionId);
  if (fresh?.firstInvoice?.id && fresh.firstInvoice.id !== read.id) {
    refuseConversion(
      'invoice_not_held',
      'A different invoice is already stored for this conversion.',
    );
  }
  if (!confirmed) {
    refuseConversion('invoice_not_held', 'The first invoice hold was not stored.');
  }
  if (fresh) record.version = fresh.version;
  record.invoiceHeld = true;
  record.awaitingCycle = false;
  record.holdSnapshot = fresh?.holdSnapshot ?? snapshot;
  record.firstInvoice = fresh?.firstInvoice ?? stored;
  return record.firstInvoice;
}

async function retryConfirm(input: {
  record: ConversionRecord;
  read: Stripe.Invoice;
  stored: StoredInvoice;
  snapshot: HoldReadBack;
  deps: ContractConversionDeps;
}): Promise<boolean> {
  const { record, read, stored, snapshot, deps } = input;
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const raced = await store.get(record.orgId, record.conversionId);
  if (raced && sameHoldEvidence(raced, stored, snapshot) && raced.firstInvoice?.id === read.id) {
    return true;
  }
  if (raced?.firstInvoice?.id !== read.id || raced.invoiceHeld === true) return false;
  return store.confirmHold({
    orgId: record.orgId,
    conversionId: record.conversionId,
    invoice: stored,
    holdSnapshot: snapshot,
    version: raced.version,
  });
}

async function retryFeeItem(
  record: ConversionRecord,
  itemId: string,
  fresh: ConversionRecord | undefined,
  deps: ContractConversionDeps,
): Promise<void> {
  if (fresh?.feeInvoiceItemId && fresh.feeInvoiceItemId !== itemId) {
    refuseConversion('invoice_not_held', 'A different fee invoice item is already stored.');
  }
  if (!fresh) refuseConversion('invoice_not_held', 'The fee invoice item could not be stored.');
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const retried = await store.rememberFeeItem({
    orgId: record.orgId,
    conversionId: record.conversionId,
    itemId,
    version: fresh.version,
  });
  const again = await store.get(record.orgId, record.conversionId);
  if (again?.feeInvoiceItemId && again.feeInvoiceItemId !== itemId) {
    refuseConversion('invoice_not_held', 'A different fee invoice item is already stored.');
  }
  if (!retried && again?.feeInvoiceItemId !== itemId) {
    refuseConversion('invoice_not_held', 'The fee invoice item could not be stored.');
  }
  if (again) record.version = again.version;
  record.feeInvoiceItemId = itemId;
}

async function copyVersion(record: ConversionRecord, deps: ContractConversionDeps): Promise<void> {
  const claimedRecord = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (claimedRecord) record.version = claimedRecord.version;
}

function sameMismatch(
  stored: ConversionRecord['invoiceMismatch'],
  state: NonNullable<ConversionRecord['invoiceMismatch']>,
): boolean {
  return samePendingMismatch(stored, state);
}
