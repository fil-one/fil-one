// A claimed draft is frozen before a covering invoice is refused.
//
// auto_advance is cleared and nothing else is written: no conversion id and
// no invoice role. The pending review is what blocks release.

import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { assertRecoverableHold } from './contract-conversion-hold-recover.ts';
import { selectDrafts } from './contract-conversion-invoice-preflight.ts';
import { noteBlockedReview } from './contract-conversion-protective-hold.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { ContractConversionRefused } from './contract-conversion-terms.ts';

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
  if (!(error instanceof ContractConversionRefused)) return false;
  if (!BLOCKING_REFUSAL.has(error.code)) return false;
  if (!draftOwnedHere(invoice, record)) return false;
  const ids = new Set<string>([invoice.id]);
  if (record.stripeSubscriptionId) {
    const selection = await selectDrafts(record, record.stripeSubscriptionId, deps);
    for (const id of selection.freezeInvoiceIds) ids.add(id);
  }
  let froze = false;
  for (const id of ids) {
    const fresh = await deps.stripe.invoices.retrieve(id);
    if (!draftOwnedHere(fresh, record)) continue;
    await deps.stripe.invoices.update(fresh.id, { auto_advance: false });
    froze = true;
  }
  if (!froze) return false;
  await noteBlockedReview(record, invoice, error.code, deps);
  return true;
}

function draftOwnedHere(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  if (invoice.status !== 'draft') return false;
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) return false;
  const subscription = subscriptionOnInvoice(invoice);
  if (!record.stripeSubscriptionId || subscription !== record.stripeSubscriptionId) return false;
  const owner = invoice.metadata?.filone_conversion_id;
  return owner === undefined || owner === record.conversionId;
}

function subscriptionOnInvoice(invoice: Stripe.Invoice): string | undefined {
  const parent = invoice.parent?.subscription_details?.subscription;
  if (typeof parent === 'string') return parent;
  const legacy = (invoice as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof legacy === 'string') return legacy;
  return legacy?.id;
}
