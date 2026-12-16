// A worker hold freezes the invoice before it reports an overlap or an ambiguity.
//
// Apply still refuses those cases before a customer-visible write. The webhook
// path cannot leave a genuine cycle free to send while it waits for a person.

import type Stripe from 'stripe';

import { planCycleHold, type CyclePlan } from './contract-conversion-cycle.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import { loadInvoiceLines, pendingMismatchState } from './contract-conversion-invoice-match.ts';
import { hasPriorFee, selectDrafts } from './contract-conversion-invoice-preflight.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { retryNotedMismatch } from './contract-conversion-stub-hold.ts';
import { CONTRACT_CONVERSION_METADATA_KEY, refuseConversion } from './contract-conversion-terms.ts';

type HoldResult = {
  ok: true;
  action: 'hold_invoice';
  held: boolean;
  invoiceId: string;
  alert?: string;
};

export interface CycleHoldHooks {
  holdDraft(
    invoice: Stripe.Invoice,
    record: ConversionRecord,
    deps: ContractConversionDeps,
  ): Promise<Stripe.Invoice>;
  finishHold(
    record: ConversionRecord,
    invoice: Stripe.Invoice,
    deps: ContractConversionDeps,
  ): Promise<HoldResult>;
  claimCandidate(
    record: ConversionRecord,
    invoice: Stripe.Invoice,
    deps: ContractConversionDeps,
  ): Promise<'claimed' | 'same' | 'other'>;
  mentioned(result: HoldResult, otherInvoiceId: string | undefined): HoldResult;
  heldAlert(invoiceId: string, alert: string): HoldResult;
  heldResult(invoiceId: string, held: boolean): HoldResult;
  waitingCycleEvent(invoice: Stripe.Invoice, deps: ContractConversionDeps): Promise<HoldResult>;
  releasedRedelivery(record: ConversionRecord, invoice: Stripe.Invoice): boolean;
}

export async function protectiveOverlap(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  hooks: CycleHoldHooks,
): Promise<HoldResult | undefined> {
  if (!record.stripeSubscriptionId) return undefined;
  const prior = await hasPriorFee(record, record.stripeSubscriptionId, invoice.id, deps);
  if (!prior) return undefined;
  const owned = await freezeGenuine(record, invoice, deps);
  const review = owned?.invoice ?? invoice;
  const reason = owned?.reason ?? 'stripe_already_invoiced';
  await rememberBlockedReview(record, review, reason, deps);
  return hooks.heldAlert(invoice.id, reason);
}

export async function noteBlockedReview(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  reason: string,
  deps: ContractConversionDeps,
): Promise<void> {
  await rememberBlockedReview(record, invoice, reason, deps);
}

export async function freezeUnmarkedDrafts(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (!record.stripeSubscriptionId) return;
  const selection = await selectDrafts(record, record.stripeSubscriptionId, deps);
  for (const invoiceId of selection.freezeInvoiceIds) {
    const draft = await deps.stripe.invoices.retrieve(invoiceId);
    await freezeOwnedDraft(draft, record, deps);
  }
}

export async function fullPeriodHold(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  hooks: CycleHoldHooks,
): Promise<
  { kind: 'stop'; result: HoldResult } | { kind: 'go'; otherInvoiceId?: string } | undefined
> {
  if (record.material.charges.firstInvoiceKind !== 'full_period') return undefined;
  if (!record.stripeSubscriptionId) {
    return { kind: 'stop', result: hooks.heldResult(invoice.id, false) };
  }
  const plan = await planCycleHold(record, record.stripeSubscriptionId, deps, invoice);
  const context = { record, invoice, deps, hooks };
  const stopped = await stoppedPlan(plan, context);
  if (stopped) return stopped;
  if (plan.action !== 'hold') return undefined;
  return chosenCycle(plan, context);
}

async function freezeGenuine(
  record: ConversionRecord,
  eventInvoice: Stripe.Invoice,
  deps: ContractConversionDeps,
): Promise<{ invoice: Stripe.Invoice; reason: 'invoice_already_exists' } | undefined> {
  // The event invoice is included in the plan. A later month's draft is still
  // not a fallback when the owned cycle is missing.
  if (record.material.charges.firstInvoiceKind !== 'full_period' || !record.stripeSubscriptionId) {
    return undefined;
  }
  const plan = await planCycleHold(record, record.stripeSubscriptionId, deps, eventInvoice);
  if (plan.action === 'owned_foreign') {
    await requireOwnedFrozen(plan.invoice, record, deps);
    return { invoice: plan.invoice, reason: 'invoice_already_exists' };
  }
  if (plan.action === 'hold') await freezeOwnedDraft(plan.invoice, record, deps);
  if (plan.action === 'many') await freezeDrafts(plan.invoices, record, deps);
  return undefined;
}

async function requireOwnedFrozen(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const frozen = await freezeOwnedDraft(invoice, record, deps);
  if (!frozen) {
    refuseConversion('invoice_not_held', 'The owned cycle invoice is not held.');
  }
}

async function freezeDrafts(
  invoices: Stripe.Invoice[],
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  for (const draft of invoices) await freezeOwnedDraft(draft, record, deps);
}

async function freezeOwnedDraft(
  invoice: Stripe.Invoice,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<boolean> {
  if (invoice.status !== 'draft' || !ownedByConversion(invoice, record)) return false;
  // Freeze only. The role metadata is for the invoice this conversion adopts.
  await deps.stripe.invoices.update(invoice.id, { auto_advance: false });
  const read = await deps.stripe.invoices.retrieve(invoice.id);
  if (read.status !== 'draft' || read.auto_advance !== false || !ownedByConversion(read, record)) {
    refuseConversion('invoice_not_held', 'The owned cycle invoice is not held.');
  }
  return true;
}

function ownedByConversion(invoice: Stripe.Invoice, record: ConversionRecord): boolean {
  const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  if (customer !== record.material.snapshot.storedStripeCustomerId) return false;
  const subscription = invoiceSubscriptionId(invoice);
  if (record.stripeSubscriptionId && subscription !== record.stripeSubscriptionId) return false;
  const owner = invoice.metadata?.[CONTRACT_CONVERSION_METADATA_KEY];
  return owner === undefined || owner === record.conversionId;
}

async function rememberBlockedReview(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  reason: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const lines = await loadInvoiceLines(invoice, deps);
  const state = pendingMismatchState(invoice, record, lines, reason);
  const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
    orgId: record.orgId,
    conversionId: record.conversionId,
    mismatch: state,
    version: record.version,
  });
  if (noted) {
    record.version += 1;
    record.invoiceMismatch = state;
    return;
  }
  await retryNotedMismatch(record, state, deps);
}

async function stoppedPlan(
  plan: CyclePlan,
  context: {
    record: ConversionRecord;
    invoice: Stripe.Invoice;
    deps: ContractConversionDeps;
    hooks: CycleHoldHooks;
  },
): Promise<{ kind: 'stop'; result: HoldResult } | undefined> {
  const { record, invoice, deps, hooks } = context;
  if (plan.action === 'owned_foreign') {
    await requireOwnedFrozen(plan.invoice, record, deps);
    await rememberBlockedReview(record, plan.invoice, 'invoice_already_exists', deps);
    return { kind: 'stop', result: hooks.heldAlert(invoice.id, 'invoice_already_exists') };
  }
  if (plan.action === 'foreign') {
    refuseConversion('invoice_not_held', 'The invoice belongs to a different conversion.');
  }
  if (plan.action === 'many') {
    await freezeDrafts(plan.invoices, record, deps);
    await rememberBlockedReview(record, invoice, 'adopted_invoice_ambiguous', deps);
    return { kind: 'stop', result: hooks.heldAlert(invoice.id, 'adopted_invoice_ambiguous') };
  }
  if (plan.action === 'finalized') return finalizedPlan(plan, record, invoice, hooks);
  if (plan.action === 'other') {
    return {
      kind: 'stop',
      result: hooks.heldAlert(invoice.id, `unrelated_draft ${plan.invoiceId}`),
    };
  }
  if (plan.action === 'wait') {
    return { kind: 'stop', result: await hooks.waitingCycleEvent(invoice, deps) };
  }
  return undefined;
}

function finalizedPlan(
  plan: Extract<CyclePlan, { action: 'finalized' }>,
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  hooks: CycleHoldHooks,
): { kind: 'stop'; result: HoldResult } {
  if (hooks.releasedRedelivery(record, invoice)) {
    return { kind: 'stop', result: hooks.heldResult(invoice.id, false) };
  }
  const result =
    plan.invoiceId === invoice.id
      ? hooks.heldAlert(invoice.id, 'invoice_not_draft')
      : hooks.heldResult(invoice.id, false);
  return { kind: 'stop', result };
}

async function chosenCycle(
  plan: Extract<CyclePlan, { action: 'hold' }>,
  context: {
    record: ConversionRecord;
    invoice: Stripe.Invoice;
    deps: ContractConversionDeps;
    hooks: CycleHoldHooks;
  },
): Promise<{ kind: 'stop'; result: HoldResult } | { kind: 'go'; otherInvoiceId?: string }> {
  const { record, invoice, deps, hooks } = context;
  if (plan.invoice.id === invoice.id) {
    return { kind: 'go', otherInvoiceId: plan.otherInvoiceId ?? record.otherInvoiceId };
  }
  if (record.firstInvoice?.id === plan.invoice.id) {
    if (record.invoiceHeld === true) {
      return {
        kind: 'stop',
        result: hooks.mentioned(
          hooks.heldResult(plan.invoice.id, true),
          plan.otherInvoiceId ?? invoice.id,
        ),
      };
    }
    const held = await hooks.finishHold(record, plan.invoice, deps);
    return {
      kind: 'stop',
      result: hooks.mentioned(held, plan.otherInvoiceId ?? record.otherInvoiceId ?? invoice.id),
    };
  }
  record.otherInvoiceId = plan.otherInvoiceId ?? invoice.id;
  const claimed = await hooks.claimCandidate(record, plan.invoice, deps);
  if (claimed === 'other') {
    return { kind: 'stop', result: hooks.heldAlert(invoice.id, 'invoice_claim_lost') };
  }
  const held = await hooks.finishHold(record, plan.invoice, deps);
  return {
    kind: 'stop',
    result: hooks.mentioned(held, plan.otherInvoiceId ?? record.otherInvoiceId ?? invoice.id),
  };
}
