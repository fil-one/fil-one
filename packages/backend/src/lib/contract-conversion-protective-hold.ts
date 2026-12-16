// A worker hold freezes the invoice before it reports an overlap or an ambiguity.
//
// Apply still refuses those cases before a customer-visible write. The webhook
// path cannot leave a genuine cycle free to send while it waits for a person.

import type Stripe from 'stripe';

import { planCycleHold, type CyclePlan } from './contract-conversion-cycle.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { unmarkedDrafts } from './contract-conversion-invoice-draft.ts';
import { loadInvoiceLines, pendingMismatchState } from './contract-conversion-invoice-match.ts';
import { hasPriorFee } from './contract-conversion-invoice-preflight.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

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
  await freezeGenuine(record, invoice, deps, hooks);
  await rememberBlockedReview(record, invoice, 'stripe_already_invoiced', deps);
  return hooks.heldAlert(invoice.id, 'stripe_already_invoiced');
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
  hooks: CycleHoldHooks,
): Promise<void> {
  if (!record.stripeSubscriptionId) return;
  const drafts = await unmarkedDrafts(record.stripeSubscriptionId, record, deps);
  for (const draft of drafts) await hooks.holdDraft(draft, record, deps);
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
  invoice: Stripe.Invoice,
  deps: ContractConversionDeps,
  hooks: CycleHoldHooks,
): Promise<void> {
  if (record.material.charges.firstInvoiceKind !== 'full_period' || !record.stripeSubscriptionId) {
    if (invoice.status === 'draft') await hooks.holdDraft(invoice, record, deps);
    return;
  }
  const plan = await planCycleHold(record, record.stripeSubscriptionId, deps);
  if (plan.action === 'hold' && plan.invoice.status === 'draft') {
    await hooks.holdDraft(plan.invoice, record, deps);
    return;
  }
  if (plan.action === 'many') {
    await freezeDrafts(plan.invoices, record, deps, hooks);
    return;
  }
  if (invoice.status === 'draft') await hooks.holdDraft(invoice, record, deps);
}

async function freezeDrafts(
  invoices: Stripe.Invoice[],
  record: ConversionRecord,
  deps: ContractConversionDeps,
  hooks: CycleHoldHooks,
): Promise<void> {
  for (const draft of invoices) {
    if (draft.status === 'draft') await hooks.holdDraft(draft, record, deps);
  }
}

async function rememberBlockedReview(
  record: ConversionRecord,
  invoice: Stripe.Invoice,
  reason: string,
  deps: ContractConversionDeps,
): Promise<void> {
  try {
    const lines = await loadInvoiceLines(invoice, deps);
    const state = pendingMismatchState(invoice, record, lines, reason);
    const noted = await conversionStore(deps.dynamo, deps.billingTableName).noteInvoiceMismatch({
      orgId: record.orgId,
      conversionId: record.conversionId,
      mismatch: state,
      version: record.version,
    });
    if (noted) record.version += 1;
  } catch {
    // The freeze already happened. The alert is what the worker returns.
  }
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
  if (plan.action === 'foreign') {
    refuseConversion('invoice_not_held', 'The invoice belongs to a different conversion.');
  }
  if (plan.action === 'many') {
    await freezeDrafts(plan.invoices, record, deps, hooks);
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
    return {
      kind: 'stop',
      result: hooks.mentioned(
        hooks.heldResult(plan.invoice.id, true),
        plan.otherInvoiceId ?? invoice.id,
      ),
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
