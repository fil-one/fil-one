// Create and adopt share one live-subscription check before a later step writes.
//
// Create compares the subscription this conversion stored. Adopt compares the
// hand-built subscription with the approval, including the meter tiers.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { adoptShapeMismatch } from './contract-conversion-adopt-check.ts';
import { assertCreatedSubscription } from './contract-conversion-create-subscription.ts';
import { activeMeterId } from './contract-conversion-prices.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { listExpandedSubscriptionItems } from './contract-conversion-subscription-items.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function recheckLiveSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.mode === 'create') {
    await assertCreatedSubscription(record, deps);
    return;
  }
  await assertApprovedShape(record, deps, liveAutomaticTax(record));
}

function liveAutomaticTax(record: ConversionRecord): boolean | 'either' | undefined {
  if (!record.material.customerChanges.automaticTax) return undefined;
  if (record.completedSteps.includes('customer_updates')) return false;
  return 'either';
}

export async function assertApprovedShape(
  record: ConversionRecord,
  deps: ContractConversionDeps,
  automaticTax?: boolean | 'either',
): Promise<void> {
  if (record.material.mode !== 'adopt') return;
  const subscriptionId = record.material.terms.stripeSubscriptionId;
  if (!subscriptionId) {
    refuseConversion('invalid_subscription_id', 'Adopt mode needs a subscription id.');
  }
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  const items = await listExpandedSubscriptionItems(subscriptionId, deps);
  const meterId = await activeMeterId(deps);
  const mismatch = adoptShapeMismatch({
    subscription,
    items,
    material: record.material,
    meterId,
    now: deps.now,
    ...(automaticTax !== undefined ? { automaticTax } : {}),
  });
  if (mismatch) {
    refuseConversion(
      'adopt_shape_mismatch',
      `The hand-built subscription does not match the terms (${mismatch}).`,
    );
  }
}
