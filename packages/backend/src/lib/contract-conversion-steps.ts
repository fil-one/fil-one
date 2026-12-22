// One conversion step. Each is safe to run again: a subscription is found by
// the conversion id before another is created, and a draft invoice is held
// instead of being created twice.
//
// Tagging happens only after commitContractBillingRow has returned. Nothing
// here voids, deletes, or marks an invoice uncollectible.

import { decideContractMeter } from './contract-billing.ts';
import { setCustomerCard } from './contract-conversion-card-step.ts';
import { commitContractBillingRow } from './contract-conversion-commit.ts';
import {
  approvedStopMetadata,
  assertCreatedSubscription,
  createSubscription,
  findConversionSubscription,
} from './contract-conversion-create-subscription.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import {
  commitManualOnlyBillingRow,
  type ManualOnlySnapshot,
} from './contract-conversion-manual.ts';
import type { ContractSnapshot } from './contract-conversion-material.ts';
import { adoptShapeMismatch } from './contract-conversion-adopt-check.ts';
import { assertEligibleCloseOut, closeOutOld } from './contract-conversion-close-out.ts';
import {
  contractRowAlreadyWritten,
  manualRowAlreadyWritten,
} from './contract-conversion-recover.ts';
import { holdFirstInvoice } from './contract-conversion-invoice-draft.ts';
import { assertInvoicesSafe } from './contract-conversion-invoice-preflight.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import { activeMeterId } from './contract-conversion-prices.ts';
import { assertApprovedShape, recheckLiveSubscription } from './contract-conversion-recheck.ts';
import { listExpandedSubscriptionItems } from './contract-conversion-subscription-items.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { CONTRACT_CONVERSION_METADATA_KEY, refuseConversion } from './contract-conversion-terms.ts';
import {
  contractSubscriptionRefusalMessage,
  verifyContractSubscription,
  type VerifiedContractSubscription,
} from './contract-conversion.ts';
import { SubscriptionStatus } from '@filone/shared';

export { adoptShapeMismatch, findConversionSubscription };

export const CREATE_STEPS = [
  'validate',
  'lease',
  'audit_intent',
  'manual_row',
  'tenants_active',
  'create_subscription',
  'verify_new_subscription',
  'commit_contract_row',
  'customer_updates',
  'tag_subscription',
  'tag_customer',
  'close_out_old',
  'set_customer_card',
  'reassert_tenants',
  'meter_postcheck',
  'hold_first_invoice',
] as const;

export const ADOPT_STEPS = [
  'validate',
  'lease',
  'audit_intent',
  'adopt_verify',
  'commit_contract_row',
  'tenants_active',
  'customer_updates',
  'tag_subscription',
  'tag_customer',
  'close_out_old',
  'set_customer_card',
  'reassert_tenants',
  'meter_postcheck',
  'hold_first_invoice',
] as const;

const READ_ONLY_STEPS = new Set([
  'validate',
  'lease',
  'audit_intent',
  'verify_new_subscription',
  'adopt_verify',
  'meter_postcheck',
]);

export function isCustomerVisibleStep(step: string): boolean {
  return !READ_ONLY_STEPS.has(step);
}

export async function runConversionStep(
  step: string,
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const action = STEP[step];
  if (action) await action(record, deps);
}

const STEP: Record<
  string,
  (record: ConversionRecord, deps: ContractConversionDeps) => Promise<void>
> = {
  validate: assertEligibleCloseOut,
  manual_row: markManual,
  tenants_active: activateTenants,
  create_subscription: createSubscription,
  verify_new_subscription: verifyNewSubscription,
  adopt_verify: verifyAdoption,
  commit_contract_row: commitRow,
  customer_updates: updateCustomer,
  tag_subscription: tagSubscription,
  tag_customer: tagCustomer,
  close_out_old: closeOutAfterRecheck,
  set_customer_card: setCustomerCard,
  audit_intent: writeAuditIntent,
  reassert_tenants: activateTenants,
  meter_postcheck: postcheckMeter,
  hold_first_invoice: holdFirstInvoice,
};

async function writeAuditIntent(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const approverId = record.approverId;
  if (!approverId) {
    refuseConversion('approver_not_allowed', 'Apply has no approver to record.');
  }
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'intent',
    actorId: approverId,
    at: deps.now.toISOString(),
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    approverId,
    attempt: record.attempt,
    outcome: record.material.extras.firstPeriod === 'comp' ? 'approved_comp' : 'approved',
    termYears: record.material.charges.termYears,
    termEndAt: record.material.charges.termEndAt,
  });
}

async function markManual(record: ConversionRecord, deps: ContractConversionDeps): Promise<void> {
  const now = deps.clock?.() ?? deps.now;
  if (Date.parse(record.material.anchorAt) < now.getTime()) {
    refuseConversion(
      'anchor_passed',
      'The stored billing anchor has passed. Preview again before applying.',
    );
  }
  const written = await commitManualOnlyBillingRow(
    record.orgId,
    manualSnapshot(record.material.snapshot),
    {
      dynamo: deps.dynamo,
      billingTableName: deps.billingTableName,
      userInfoTableName: deps.userInfoTableName,
      now: deps.now,
    },
  );
  if (written.ok) return;
  if (written.reason === 'concurrent_change' && (await manualRowAlreadyWritten(record, deps))) {
    return;
  }
  refuseConversion(written.reason, 'The billing row could not be marked manual.');
}

function manualSnapshot(snapshot: ContractSnapshot): ManualOnlySnapshot {
  return {
    storedStripeCustomerId: snapshot.storedStripeCustomerId,
    ...(snapshot.subscriptionStatus !== null
      ? { subscriptionStatus: snapshot.subscriptionStatus }
      : {}),
    ...(snapshot.seenSubscriptionId !== null
      ? { seenSubscriptionId: snapshot.seenSubscriptionId }
      : {}),
    ...(snapshot.billingMode !== null ? { billingMode: snapshot.billingMode } : {}),
  };
}

async function activateTenants(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await deps.setTenantsActive(record.orgId);
}

async function verifyNewSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = requiredSubscription(record);
  const verified = await verifyOwned(record, subscriptionId, deps);
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY] !== record.conversionId) {
    refuseConversion(
      'subscription_changed',
      'The new subscription is not the one this conversion created.',
    );
  }
  await assertCreatedSubscription(record, deps);
  if (subscription.metadata?.billing_mode === 'contract') {
    refuseConversion(
      'outcome_uncertain',
      'The new subscription was tagged before the billing row was a contract.',
    );
  }
  if (verified.stripeCustomerId !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion('wrong_customer', 'The new subscription belongs to a different customer.');
  }
  record.targetStripeStatus = subscription.status;
}

async function verifyAdoption(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = record.material.terms.stripeSubscriptionId;
  if (!subscriptionId)
    refuseConversion('invalid_subscription_id', 'Adopt mode needs a subscription id.');
  await verifyOwned(record, subscriptionId, deps);
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  const items = await readAdoptionItems(subscriptionId, deps);
  const meterId = await activeMeterId(deps);
  const mismatch = adoptShapeMismatch({
    subscription,
    items,
    material: record.material,
    meterId,
    now: deps.now,
  });
  if (mismatch) {
    refuseConversion(
      'adopt_shape_mismatch',
      `The hand-built subscription does not match the terms (${mismatch}).`,
    );
  }
  const licensed = items.find((item) => item.price?.recurring?.usage_type === 'licensed');
  if (licensed?.price?.id) record.feePriceId = licensed.price.id;
  if (licensed?.id) record.feeSubscriptionItemId = licensed.id;
  const metered = items.find((item) => item.price?.recurring?.usage_type === 'metered');
  if (metered?.price?.id) record.meteredPriceId = metered.price.id;
  if (metered?.id) record.meteredSubscriptionItemId = metered.id;
  record.stripeSubscriptionId = subscriptionId;
  record.targetStripeStatus = subscription.status;
}

async function readAdoptionItems(subscriptionId: string, deps: ContractConversionDeps) {
  try {
    return await listExpandedSubscriptionItems(subscriptionId, deps);
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('adopt_shape_mismatch', 'The subscription items could not be read.');
    }
    throw error;
  }
}

async function commitRow(record: ConversionRecord, deps: ContractConversionDeps): Promise<void> {
  await assertInvoicesSafe(record, deps);
  if (record.material.mode === 'create') await assertCreatedSubscription(record, deps);
  await assertApprovedShape(record, deps);
  const subscriptionId = requiredSubscription(record);
  const verified = await verifyOwned(record, subscriptionId, deps);
  const snapshot = record.material.snapshot;
  const afterManual = record.completedSteps.includes('manual_row');
  const expected: VerifiedContractSubscription = {
    ...verified,
    storedStripeCustomerId: snapshot.storedStripeCustomerId,
    ...(afterManual
      ? { subscriptionStatus: SubscriptionStatus.Manual }
      : snapshot.subscriptionStatus !== null
        ? { subscriptionStatus: snapshot.subscriptionStatus }
        : { subscriptionStatus: undefined }),
    ...(snapshot.seenSubscriptionId !== null
      ? { seenSubscriptionId: snapshot.seenSubscriptionId }
      : { seenSubscriptionId: undefined }),
    ...(snapshot.billingMode !== null
      ? { billingMode: snapshot.billingMode }
      : { billingMode: undefined }),
  };
  const charges = record.material.charges;
  const written = await commitContractBillingRow(
    expected,
    {
      orgId: record.orgId,
      subscriptionId,
      stripeCustomerId: snapshot.storedStripeCustomerId,
      meterEventName: deps.meterEventName,
    },
    deps,
    {
      termEndAt: charges.termEndAt,
      renewalNoticeAt: charges.renewalNoticeAt,
      termYears: charges.termYears,
      autoRenew: record.material.terms.autoRenew,
    },
  );
  if (written.ok) return;
  if (
    (written.reason === 'subscription_changed' || written.reason === 'concurrent_change') &&
    (await contractRowAlreadyWritten(record, deps))
  ) {
    return;
  }
  refuseConversion(written.reason, 'The billing row could not be marked as a contract.');
}

async function verifyOwned(
  record: ConversionRecord,
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<VerifiedContractSubscription> {
  const verified = await verifyContractSubscription(
    {
      orgId: record.orgId,
      subscriptionId,
      stripeCustomerId: record.material.snapshot.storedStripeCustomerId,
      meterEventName: deps.meterEventName,
    },
    deps,
  );
  if (!verified.ok)
    refuseConversion(verified.reason, contractSubscriptionRefusalMessage(verified.reason));
  return verified;
}

async function updateCustomer(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await recheckLiveSubscription(record, deps);
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const changes = record.material.customerChanges;
  if (changes.email) await deps.stripe.customers.update(customerId, { email: changes.email.to });
  await copyTaxId(customerId, changes.taxId, deps);
  if (record.material.mode === 'adopt' && changes.automaticTax && record.stripeSubscriptionId) {
    await deps.stripe.subscriptions.update(record.stripeSubscriptionId, {
      automatic_tax: { enabled: false },
    });
  }
}

async function copyTaxId(
  customerId: string,
  taxId: { type: string; value: string } | null,
  deps: ContractConversionDeps,
): Promise<void> {
  if (!taxId) return;
  let existing;
  try {
    existing = await collectStripePages((startingAfter) =>
      deps.stripe.customers.listTaxIds(customerId, {
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('stripe_page_incomplete', 'The customer tax ids could not be read.');
    }
    throw error;
  }
  if (existing.some((item) => item.type === taxId.type && item.value === taxId.value)) return;
  // Stripe checks the type. The form copies the value the order form named.
  await deps.stripe.customers.createTaxId(customerId, taxId);
}

async function closeOutAfterRecheck(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await assertInvoicesSafe(record, deps);
  await recheckLiveSubscription(record, deps);
  await closeOutOld(record, deps);
}

async function tagSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await assertInvoicesSafe(record, deps);
  await recheckLiveSubscription(record, deps);
  await deps.stripe.subscriptions.update(requiredSubscription(record), {
    metadata: {
      billing_mode: 'contract',
      [CONTRACT_CONVERSION_METADATA_KEY]: record.conversionId,
      orgId: record.orgId,
      ...approvedStopMetadata(record),
    },
  });
}

async function tagCustomer(record: ConversionRecord, deps: ContractConversionDeps): Promise<void> {
  await recheckLiveSubscription(record, deps);
  await deps.stripe.customers.update(record.material.snapshot.storedStripeCustomerId, {
    metadata: { billing_mode: 'contract' },
  });
}

async function postcheckMeter(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const decision = await decideContractMeter({
    subscriptionId: record.stripeSubscriptionId,
    stripeCustomerId: record.material.snapshot.storedStripeCustomerId,
    nowMs: deps.now.getTime(),
    meterEventName: deps.meterEventName,
    retrieveMeter: (meterId) => deps.stripe.billing.meters.retrieve(meterId),
    retrieveSubscription: (subscriptionId) => deps.stripe.subscriptions.retrieve(subscriptionId),
    retrieveCustomer: (customerId) => deps.stripe.customers.retrieve(customerId),
    isResourceMissing: deps.isResourceMissing,
  });
  record.wouldMeter = decision.ok;
  if (!decision.ok) record.meterSkipReason = decision.reason;
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
