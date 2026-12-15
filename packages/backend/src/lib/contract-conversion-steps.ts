// One conversion step. Each is safe to run again: a subscription is found by
// the conversion id before another is created, and a draft invoice is held
// instead of being created twice.
//
// Tagging happens only after commitContractBillingRow has returned. Nothing
// here voids, deletes, or marks an invoice uncollectible.

import type Stripe from 'stripe';

import {
  APPROVED_STOP_METADATA_KEY,
  decideContractMeter,
  isTaggedContractSibling,
} from './contract-billing.ts';
import { assertUsableDefaultCard } from './contract-card-guard.ts';
import { subscriptionBillingAnchor } from './contract-conversion-charges.ts';
import { commitContractBillingRow } from './contract-conversion-commit.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { invoiceSubscriptionId } from './contract-conversion-invoice-hold.ts';
import {
  commitManualOnlyBillingRow,
  type ManualOnlySnapshot,
} from './contract-conversion-manual.ts';
import type { ContractSnapshot } from './contract-conversion-material.ts';
import { adoptShapeMismatch } from './contract-conversion-adopt-check.ts';

export { adoptShapeMismatch };
import { assertEligibleCloseOut, closeOutOld } from './contract-conversion-close-out.ts';
import {
  contractRowAlreadyWritten,
  manualRowAlreadyWritten,
} from './contract-conversion-recover.ts';
import { holdFirstInvoice } from './contract-conversion-invoice-draft.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import { activeMeterId, ensureContractPrices } from './contract-conversion-prices.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { CONTRACT_CONVERSION_METADATA_KEY, refuseConversion } from './contract-conversion-terms.ts';
import {
  contractSubscriptionRefusalMessage,
  verifyContractSubscription,
  type VerifiedContractSubscription,
} from './contract-conversion.ts';
import { SubscriptionStatus } from '@filone/shared';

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
  close_out_old: closeOutOld,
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
    outcome: 'approved',
  });
}

async function markManual(record: ConversionRecord, deps: ContractConversionDeps): Promise<void> {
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

async function createSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
  await assertUsableDefaultCard(record, deps);
  const customerId = record.material.snapshot.storedStripeCustomerId;
  const existing = await listSubscriptions(customerId, deps);
  const ours = existing.find((subscription) =>
    belongsToConversion(subscription, record.conversionId),
  );
  if (existing.some((subscription) => isTaggedContractSibling(subscription, ours?.id ?? ''))) {
    refuseConversion(
      'tagged_contract_sibling',
      'An open subscription is already tagged as a contract.',
    );
  }
  if (ours) {
    record.stripeSubscriptionId = ours.id;
    await assertStripeDidNotInvoice(ours.id, deps);
    return;
  }
  const prices = await ensureContractPrices(record, deps);
  const customer = await deps.stripe.customers.retrieve(customerId);
  const created = await deps.stripe.subscriptions.create(
    subscriptionParams(record, prices, userIdOf(customer)),
    { idempotencyKey: `contract-subscription-${record.conversionId}` },
  );
  record.stripeSubscriptionId = created.id;
  await assertStripeDidNotInvoice(created.id, deps);
}

function belongsToConversion(subscription: Stripe.Subscription, conversionId: string): boolean {
  if (subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY] !== conversionId) return false;
  return subscription.status !== 'canceled' && subscription.status !== 'incomplete_expired';
}

function userIdOf(customer: Stripe.Customer | Stripe.DeletedCustomer): string | undefined {
  if (customer.deleted) return undefined;
  const userId = customer.metadata?.userId;
  return typeof userId === 'string' && userId ? userId : undefined;
}

function subscriptionParams(
  record: ConversionRecord,
  prices: { feePriceId: string; overagePriceId: string },
  userId: string | undefined,
): Record<string, unknown> {
  const terms = record.material.terms;
  return {
    customer: record.material.snapshot.storedStripeCustomerId,
    items: [{ price: prices.feePriceId }, { price: prices.overagePriceId }],
    collection_method: terms.collectionMethod,
    ...(terms.daysUntilDue !== null ? { days_until_due: terms.daysUntilDue } : {}),
    billing_cycle_anchor: unix(
      subscriptionBillingAnchor(
        record.material.anchorAt,
        terms.billingCadence,
        record.material.charges.nextAutomatic?.at ?? null,
      ),
    ),
    proration_behavior: 'none',
    automatic_tax: { enabled: false },
    payment_behavior: 'allow_incomplete',
    billing_mode: { type: 'flexible' },
    metadata: {
      [CONTRACT_CONVERSION_METADATA_KEY]: record.conversionId,
      orgId: record.orgId,
      ...(userId ? { userId } : {}),
      ...approvedStopMetadata(record),
    },
    ...(record.material.charges.cancelAt
      ? { cancel_at: unix(record.material.charges.cancelAt) }
      : {}),
  };
}

async function listSubscriptions(
  customerId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription[]> {
  return collectStripePages((startingAfter) =>
    deps.stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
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
  const written = await commitContractBillingRow(
    expected,
    {
      orgId: record.orgId,
      subscriptionId,
      stripeCustomerId: snapshot.storedStripeCustomerId,
      meterEventName: deps.meterEventName,
    },
    deps,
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

async function tagSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<void> {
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
  await assertUsableDefaultCard(record, deps);
  const methodId = record.cardPaymentMethodId ?? record.material.snapshot.defaultPaymentMethodId;
  if (!methodId) return;
  await deps.stripe.customers.update(record.material.snapshot.storedStripeCustomerId, {
    invoice_settings: { default_payment_method: methodId },
  });
}

function approvedStopMetadata(record: ConversionRecord): Record<string, string> {
  const cancelAt = record.material.charges.cancelAt;
  if (!cancelAt) return {};
  return { [APPROVED_STOP_METADATA_KEY]: String(unix(cancelAt)) };
}

function requiredSubscription(record: ConversionRecord): string {
  if (!record.stripeSubscriptionId) {
    refuseConversion('subscription_missing', 'The conversion has no contract subscription yet.');
  }
  return record.stripeSubscriptionId;
}

export async function findConversionSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription | undefined> {
  const existing = await listSubscriptions(record.material.snapshot.storedStripeCustomerId, deps);
  return existing.find((subscription) => belongsToConversion(subscription, record.conversionId));
}

async function assertStripeDidNotInvoice(
  subscriptionId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.latest_invoice) {
    refuseConversion(
      'stripe_already_invoiced',
      'Stripe already invoiced the new subscription. The conversion stopped before creating its own draft.',
    );
  }
  for (const status of ['open', 'paid'] as const) {
    const listed = await collectStripePages((startingAfter) =>
      deps.stripe.invoices.list({
        subscription: subscriptionId,
        status,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
    for (const invoice of listed) {
      const full = await deps.stripe.invoices.retrieve(invoice.id);
      if (invoiceSubscriptionId(full) === subscriptionId) {
        refuseConversion(
          'stripe_already_invoiced',
          'Stripe already has an open or paid invoice on the new subscription.',
        );
      }
    }
  }
}

function unix(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
