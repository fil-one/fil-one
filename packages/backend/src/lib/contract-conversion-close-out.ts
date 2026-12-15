// Close out the old self-serve or trial subscription. An existing contract
// subscription is left as it is.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function closeOutOld(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const plan = record.material.closeOut;
  if (plan.action === 'none' || !plan.subscriptionId) return;
  if (plan.subscriptionId === record.stripeSubscriptionId) return;
  const current = await deps.stripe.subscriptions.retrieve(plan.subscriptionId);
  if (current.status === 'canceled' || current.status === 'incomplete_expired') return;
  if (current.metadata?.billing_mode === 'contract') {
    refuseConversion(
      'contract_subscription_protected',
      'The old subscription is already a contract. It was not canceled or changed.',
    );
  }
  if (plan.action === 'cancel_trial') {
    await deps.stripe.subscriptions.cancel(plan.subscriptionId, {
      invoice_now: false,
      prorate: false,
    });
    return;
  }
  if (plan.collection === 'email') {
    await deps.stripe.subscriptions.update(plan.subscriptionId, {
      collection_method: 'send_invoice',
      days_until_due: 30,
    });
  }
  await deps.stripe.subscriptions.cancel(plan.subscriptionId, {
    invoice_now: true,
    prorate: false,
  });
}
