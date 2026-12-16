// A claimed draft is frozen before a covering invoice is refused.
//
// auto_advance is cleared and nothing else is written: no conversion id and
// no invoice role. The pending review is what blocks release.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { assertRecoverableHold } from './contract-conversion-hold-recover.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { loadInvoiceLines } from './contract-conversion-invoice-match.ts';
import { isFreezableRelatedLine, selectDrafts } from './contract-conversion-invoice-preflight.ts';
import { noteBlockedReview } from './contract-conversion-protective-hold.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { ContractConversionRefused, refuseConversion } from './contract-conversion-terms.ts';

const BLOCKING_REFUSAL = new Set([
  'invoice_already_exists',
  'stripe_already_invoiced',
  'adopted_invoice_ambiguous',
]);

export async function freshDraftForHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<Stripe.Invoice | 'not_draft'> {
  const first = await assertRecoverableHold(record, invoice, deps);
  if (first === 'not_draft') return 'not_draft';
  const fresh = await deps.stripe.invoices.retrieve(invoice.id);
  const again = await assertRecoverableHold(record, fresh, deps);
  if (again === 'not_draft') return 'not_draft';
  return fresh;
}

export async function freezeBlockedClaim(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  error: unknown,
  deps: ContractConversionDeps,
): Promise<boolean> {
  if (!isBlockingRefusal(error) || !draftOwnedHere(invoice, record)) return false;
  const fresh = await deps.stripe.invoices.retrieve(invoice.id);
  if (!draftOwnedHere(fresh, record)) return false;
  const owner = fresh.metadata?.filone_conversion_id;
  await deps.stripe.invoices.update(fresh.id, { auto_advance: false });
  const frozen = await deps.stripe.invoices.retrieve(fresh.id);
  if (
    frozen.status !== 'draft' ||
    frozen.auto_advance !== false ||
    frozen.metadata?.filone_conversion_id !== owner ||
    !draftOwnedHere(frozen, record)
  ) {
    refuseConversion('invoice_not_held', 'The claimed draft was not frozen.');
  }
  await noteBlockedReview(record, frozen, error.code, deps);
  await freezeRelatedCandidates(record, frozen.id, deps);
  return true;
}

function isBlockingRefusal(error: unknown): error is ContractConversionRefused {
  return error instanceof ContractConversionRefused && BLOCKING_REFUSAL.has(error.code);
}

async function freezeRelatedCandidates(
  record: ConversionRecord,
  claimedId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (!record.stripeSubscriptionId) return;
  const selection = await selectDrafts(record, record.stripeSubscriptionId, deps);
  for (const id of selection.relatedInvoiceIds) {
    if (id === claimedId) continue;
    const related = await deps.stripe.invoices.retrieve(id);
    if (!draftOwnedHere(related, record)) continue;
    const lines = await loadInvoiceLines(related, deps);
    if (!lines.some((line) => isFreezableRelatedLine(line, record))) continue;
    await deps.stripe.invoices.update(related.id, { auto_advance: false });
  }
}

function draftOwnedHere(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  if (invoice.status !== 'draft') return false;
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) return false;
  const subscription = invoiceSubscriptionId(invoice);
  if (!record.stripeSubscriptionId || subscription !== record.stripeSubscriptionId) return false;
  const owner = invoice.metadata?.filone_conversion_id;
  return owner === undefined || owner === record.conversionId;
}
