// One conversion step. Each is safe to run again: a subscription is found by
// the conversion id before another is created, and a draft invoice is held
// instead of being created twice.
//
// Tagging happens only after commitContractBillingRow has returned. Nothing
// here voids, deletes, or marks an invoice uncollectible.

import type Stripe from 'stripe';

import { decideContractMeter } from './contract-billing.ts';
import { assertUsableDefaultCard, CARD_CHANGED_NEXT } from './contract-card-guard.ts';
import { rememberCardIntent } from './contract-conversion-card-intent.ts';
import { defaultPaymentMethodId } from './contract-conversion-load.ts';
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
import { collectStripePages } from './contract-conversion-pages.ts';
import { activeMeterId } from './contract-conversion-prices.ts';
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
  if (Date.parse(record.material.anchorAt) <= now.getTime()) {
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
  const items = await listSubscriptionItems(subscriptionId, deps);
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

async function listSubscriptionItems(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.SubscriptionItem[]> {
  return collectStripePages((startingAfter) =>
    deps.stripe.subscriptionItems.list({
      subscription: subscriptionId,
      limit: 100,
      expand: ['data.price.tiers'],
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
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

async function assertApprovedShape(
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
  const items = await listSubscriptionItems(subscriptionId, deps);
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
  const existing = await collectStripePages((startingAfter) =>
    deps.stripe.customers.listTaxIds(customerId, {
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
  if (existing.some((item) => item.type === taxId.type && item.value === taxId.value)) return;
  // Stripe checks the type. The form copies the value the order form named.
  await deps.stripe.customers.createTaxId(customerId, taxId);
}

async function recheckLiveSubscription(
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

async function setCustomerCard(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  if (record.material.terms.collectionMethod !== 'charge_automatically') return;
  await recheckLiveSubscription(record, deps);
  const methodId = record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId;
  if (!methodId) return;
  await assertUsableDefaultCard(record, deps);
  const live = await stableCustomerDefault(record, deps);
  if (record.cardSetIntentId === methodId && live === methodId) {
    record.provenCardPaymentMethodId = methodId;
    return;
  }
  const intent = await rememberCardIntent(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    methodId,
    version: record.version,
  });
  if (intent === 'conflict') {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  if (intent === 'stored') record.version += 1;
  if (intent === 'present') await copyStoredVersion(record, deps);
  record.cardSetIntentId = methodId;
  await deps.stripe.customers.update(record.material.snapshot.storedStripeCustomerId, {
    invoice_settings: { default_payment_method: methodId },
  });
  record.provenCardPaymentMethodId = methodId;
}

async function stableCustomerDefault(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<string | null> {
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const first = await deps.stripe.customers.retrieve(customerId);
  const second = await deps.stripe.customers.retrieve(customerId);
  const firstId = 'deleted' in first && first.deleted ? null : defaultPaymentMethodId(first);
  const secondId = 'deleted' in second && second.deleted ? null : defaultPaymentMethodId(second);
  if (firstId !== secondId) {
    refuseConversion(
      'card_changed',
      `The customer default card changed after it was set. ${CARD_CHANGED_NEXT}`,
    );
  }
  return secondId;
}

async function copyStoredVersion(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  const fresh = await conversionStore(deps.dynamo, deps.billingTableName).get(
    record.orgId,
    record.conversionId,
  );
  if (fresh) record.version = fresh.version;
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}
