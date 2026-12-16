// An approver finishes a failed conversion that cannot be applied again.
//
// A claim that expired while applying is failed first. The live subscription
// is read from Stripe and compared with the billing row. Abandon and supersede
// both free the lease. The result says whether a new create will be refused.

import { BillingMode } from '@filone/shared';
import type Stripe from 'stripe';

import type { ContractActorInput, ContractConversionDeps } from './contract-conversion-deps.ts';
import { readBilling } from './contract-conversion-recover.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { failExpiredApplying } from './contract-conversion-record-expire.ts';
import { finishStoredTerminal } from './contract-conversion-record-terminal.ts';
import { findConversionSubscription } from './contract-conversion-steps.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface ResolveResidual {
  billingMode: string | null;
  subscriptionStatus: string | null;
  subscriptionId: string | null;
  stripeCustomerId: string | null;
  liveStatus: string | null;
  liveBillingMode: string | null;
  blocksNewCreate: boolean;
  /** False when the billing row still points at a different subscription. */
  rowMatchesLiveSubscription: boolean;
  note: string;
}

export async function resolveContractConversion(
  input: {
    orgId: string;
    backendConversionId: string;
    actor: ContractActorInput;
    disposition: 'abandon' | 'supersede';
    liveSubscriptionId: string | null;
    liveBillingMode: string | null;
  },
  deps: ContractConversionDeps,
): Promise<{
  ok: true;
  action: 'resolve';
  state: 'abandoned' | 'superseded';
  stripeSubscriptionId: string | null;
  residual: ResolveResidual;
}> {
  if (!deps.approverAllowlist.includes(input.actor.id)) {
    refuseConversion('approver_not_allowed', 'The actor is not on the approver list.');
  }
  let record = await requireRecord(input.orgId, input.backendConversionId, deps);
  record = await failIfClaimExpired(record, deps);
  if (record.state !== 'failed') {
    refuseConversion('resolve_not_failed', 'Only a failed conversion can be resolved.');
  }
  const live = await assertLiveState(record, input, deps);
  const state = input.disposition === 'abandon' ? 'abandoned' : 'superseded';
  const at = deps.now.toISOString();
  const finished = await finishStoredTerminal(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    version: record.version,
    from: 'failed',
    state,
    actorId: input.actor.id,
    at,
    requireNothingWritten: false,
  });
  if (!finished) {
    refuseConversion('resolve_conflict', 'The conversion changed before it could be resolved.');
  }
  await conversionStore(deps.dynamo, deps.billingTableName).recordAudit({
    orgId: record.orgId,
    conversionId: record.conversionId,
    kind: 'resolve',
    actorId: input.actor.id,
    at,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    approverId: input.actor.id,
    attempt: record.attempt,
    outcome: state,
    operationId: `resolve-${record.version}-${state}`,
  });
  return {
    ok: true,
    action: 'resolve',
    state,
    stripeSubscriptionId: record.stripeSubscriptionId ?? live.subscription?.id ?? null,
    residual: live.residual,
  };
}

async function failIfClaimExpired(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  if (record.state !== 'applying') return record;
  if (!record.applyExpiresAt || record.applyExpiresAt >= deps.now.toISOString()) {
    refuseConversion(
      'conversion_in_progress',
      'Apply is still running. Resolve it after it stops.',
    );
  }
  const failed = await failExpiredApplying(deps.dynamo, deps.billingTableName, {
    orgId: record.orgId,
    conversionId: record.conversionId,
    attempt: record.attempt,
    version: record.version,
    now: deps.now.toISOString(),
  });
  if (!failed) {
    refuseConversion('resolve_conflict', 'The apply claim changed before it could be failed.');
  }
  return requireRecord(record.orgId, record.conversionId, deps);
}

async function assertLiveState(
  record: ConversionRecord,
  input: { liveSubscriptionId: string | null; liveBillingMode: string | null },
  deps: ContractConversionDeps,
): Promise<{ subscription: Stripe.Subscription | undefined; residual: ResolveResidual }> {
  const row = await readBilling(record.orgId, deps);
  const mode = row?.billingMode ?? null;
  if (mode !== input.liveBillingMode) {
    refuseConversion(
      'live_state_mismatch',
      'The billing row is not the one the approver verified.',
    );
  }
  const subscription = await liveSubscription(record, deps);
  if ((subscription?.id ?? null) !== input.liveSubscriptionId) {
    refuseConversion(
      'live_state_mismatch',
      'The contract subscription is not the one the approver verified.',
    );
  }
  if (subscription) {
    assertSubscriptionIdentity(record, subscription);
    assertRowCustomer(row?.stripeCustomerId, subscription);
  }
  return { subscription, residual: residualOf(row, subscription) };
}

function assertRowCustomer(
  stripeCustomerId: string | undefined,
  subscription: Stripe.Subscription,
): void {
  if (!stripeCustomerId) return;
  if (stripeCustomerId !== customerId(subscription.customer)) {
    refuseConversion('live_state_mismatch', 'The billing row names a different Stripe customer.');
  }
}

function assertSubscriptionIdentity(
  record: ConversionRecord,
  subscription: Stripe.Subscription,
): void {
  const customer = customerId(subscription.customer);
  if (!customer || customer !== record.material.snapshot.storedStripeCustomerId) {
    refuseConversion(
      'live_state_mismatch',
      'The live subscription belongs to a different customer.',
    );
  }
  const marked = subscription.metadata?.filone_conversion_id;
  if (marked && marked !== record.conversionId) {
    refuseConversion(
      'live_state_mismatch',
      'The live subscription belongs to a different conversion.',
    );
  }
  if (record.stripeSubscriptionId && subscription.id !== record.stripeSubscriptionId) {
    refuseConversion(
      'live_state_mismatch',
      'The live subscription is not the one this conversion stored.',
    );
  }
  if (record.targetStripeStatus && subscription.status !== record.targetStripeStatus) {
    refuseConversion(
      'live_state_mismatch',
      'The live subscription status is not the one this conversion verified.',
    );
  }
}

function residualOf(
  row:
    | {
        stripeCustomerId?: string;
        subscriptionStatus?: string;
        subscriptionId?: string;
        billingMode?: string;
      }
    | undefined,
  subscription: Stripe.Subscription | undefined,
): ResolveResidual {
  const blocksNewCreate = row?.billingMode === BillingMode.Contract;
  const rowMatchesLiveSubscription = !subscription || row?.subscriptionId === subscription.id;
  return {
    billingMode: row?.billingMode ?? null,
    subscriptionStatus: row?.subscriptionStatus ?? null,
    subscriptionId: row?.subscriptionId ?? null,
    stripeCustomerId: row?.stripeCustomerId ?? null,
    liveStatus: subscription?.status ?? null,
    liveBillingMode: subscription?.metadata?.billing_mode ?? null,
    blocksNewCreate,
    rowMatchesLiveSubscription,
    note: residualNote(blocksNewCreate, rowMatchesLiveSubscription),
  };
}

function residualNote(blocksNewCreate: boolean, rowMatchesLiveSubscription: boolean): string {
  if (blocksNewCreate) {
    return 'Create mode will refuse this row because it is already a contract. Adopt the live subscription instead.';
  }
  if (!rowMatchesLiveSubscription) {
    return 'The billing row still points at a different subscription. A new create can start. Adopt has to name the subscription the row should keep.';
  }
  return 'A new preview can start. Create mode is available while the billing row is not a contract.';
}

async function liveSubscription(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription | undefined> {
  if (record.stripeSubscriptionId) {
    return deps.stripe.subscriptions.retrieve(record.stripeSubscriptionId);
  }
  return findConversionSubscription(record, deps);
}

function customerId(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
  return undefined;
}

async function requireRecord(
  orgId: string,
  conversionId: string,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  const record = await conversionStore(deps.dynamo, deps.billingTableName).get(orgId, conversionId);
  if (!record || record.orgId !== orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that id.');
  }
  return record;
}
