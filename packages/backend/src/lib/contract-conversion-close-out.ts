// Close out the old self-serve or trial subscription.
//
// An existing contract subscription is left as it is. The subscription is
// read again immediately before cancel. An already invoiced subscription, or
// a manual row with no contract marker, is refused unless that subscription
// carries an approved stop.

import type Stripe from 'stripe';

import { APPROVED_STOP_METADATA_KEY } from './contract-billing.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { CloseOutPlan } from './contract-conversion-material.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const SELF_SERVE = new Set(['active', 'past_due', 'unpaid']);
const CLOSEOUT_BY = 'filone_closeout_by';

export async function assertEligibleCloseOut(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const plan = record.material.closeOut;
  if (plan.action === 'none' || !plan.subscriptionId) return;
  const current = await deps.stripe.subscriptions.retrieve(plan.subscriptionId);
  const code = closeOutBlock(record, current, true);
  if (code) refuseCloseOut(code);
}

export async function closeOutOld(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const plan = record.material.closeOut;
  if (plan.action === 'none' || !plan.subscriptionId) return;
  if (plan.subscriptionId === record.stripeSubscriptionId) return;
  const current = await deps.stripe.subscriptions.retrieve(plan.subscriptionId);
  if (ended(current)) return;
  const blocked = closeOutBlock(record, current, true);
  if (blocked) refuseCloseOut(blocked);
  const again = await deps.stripe.subscriptions.retrieve(plan.subscriptionId);
  if (ended(again)) return;
  const stillBlocked = closeOutBlock(record, again, true);
  if (stillBlocked) refuseCloseOut(stillBlocked);
  if (plan.action === 'cancel_trial') {
    await deps.stripe.subscriptions.cancel(plan.subscriptionId, {
      invoice_now: false,
      prorate: false,
    });
    return;
  }
  await cancelWithUsage(record, plan, deps);
}

function cancelWithUsage(
  record: ConversionRecord,
  plan: CloseOutPlan,
  deps: ContractConversionDeps,
): Promise<unknown> {
  const subscriptionId = plan.subscriptionId;
  if (!subscriptionId) return Promise.resolve();
  return cancelAfterCollection(record, plan, subscriptionId, deps);
}

async function cancelAfterCollection(
  record: ConversionRecord,
  plan: CloseOutPlan,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  if (plan.collection === 'email') await switchToInvoice(record, subscriptionId, deps);
  const finalRead = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (ended(finalRead)) return;
  const blocked = closeOutBlock(record, finalRead, true);
  if (blocked) refuseCloseOut(blocked);
  await deps.stripe.subscriptions.cancel(subscriptionId, { invoice_now: true, prorate: false });
}

async function switchToInvoice(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const current = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (!ours(current, record.conversionId)) {
    if (current.collection_method === 'send_invoice') refuseCloseOut('old_subscription_invoiced');
    await deps.stripe.subscriptions.update(subscriptionId, {
      collection_method: 'send_invoice',
      days_until_due: 30,
      metadata: { ...(current.metadata ?? {}), [CLOSEOUT_BY]: record.conversionId },
    });
  }
  const after = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (after.collection_method !== 'send_invoice' || !ours(after, record.conversionId)) {
    refuseCloseOut('old_subscription_invoiced');
  }
}

function ours(subscription: Stripe.Subscription, conversionId: string): boolean {
  return (
    subscription.collection_method === 'send_invoice' &&
    subscription.metadata?.[CLOSEOUT_BY] === conversionId
  );
}

export function closeOutBlock(
  record: ConversionRecord,
  subscription: Stripe.Subscription,
  _beforeWrite: boolean,
): string | undefined {
  if (ended(subscription)) return undefined;
  const stop = approvedStop(subscription);
  if (subscription.metadata?.billing_mode === 'contract' && !stop) {
    return 'contract_subscription_protected';
  }
  if (
    subscription.collection_method === 'send_invoice' &&
    !stop &&
    !switchedByUs(record, subscription)
  ) {
    return 'old_subscription_invoiced';
  }
  const unmarked =
    record.material.snapshot.subscriptionStatus === 'manual' &&
    record.material.snapshot.billingMode !== 'contract';
  if (unmarked && !stop) return 'unmarked_manual_row';
  if (eligible(subscription) || switchedByUs(record, subscription)) return undefined;
  return 'old_subscription_not_eligible';
}

function switchedByUs(record: ConversionRecord, subscription: Stripe.Subscription): boolean {
  if (subscription.metadata?.[CLOSEOUT_BY] !== record.conversionId) return false;
  if (subscription.collection_method !== 'send_invoice') return false;
  return subscription.status === 'trialing' || SELF_SERVE.has(subscription.status);
}

function eligible(subscription: Stripe.Subscription): boolean {
  if (subscription.collection_method !== 'charge_automatically') return false;
  return subscription.status === 'trialing' || SELF_SERVE.has(subscription.status);
}

function approvedStop(subscription: Stripe.Subscription): boolean {
  const value = subscription.metadata?.[APPROVED_STOP_METADATA_KEY];
  if (typeof value !== 'string' || value.length === 0 || subscription.cancel_at == null) {
    return false;
  }
  return value === String(subscription.cancel_at);
}

function ended(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'canceled' || subscription.status === 'incomplete_expired';
}

function refuseCloseOut(code: string): never {
  if (code === 'contract_subscription_protected') {
    refuseConversion(
      code,
      'The old subscription is already a contract. It was not canceled or changed.',
    );
  }
  if (code === 'old_subscription_invoiced') {
    refuseConversion(code, 'The old subscription is already invoiced. It was not canceled.');
  }
  if (code === 'unmarked_manual_row') {
    refuseConversion(
      code,
      'The billing row is manual and is not a contract. The old subscription was not canceled.',
    );
  }
  refuseConversion(code, 'The old subscription is not an eligible trial or self-serve plan.');
}
