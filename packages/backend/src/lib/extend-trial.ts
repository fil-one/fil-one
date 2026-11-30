// Extending a trial, and optionally overriding its storage and egress caps.
//
// The caller names the user-facing trial end — the instant stored as
// `trialEndsAt`. Stripe's `trial_end` is that instant plus the 7-day grace
// period, with no proration, matching the trial a new account is given. The
// previous script stored the same instant in both places and so dropped the
// grace period on Stripe's side.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SubscriptionStatus, TB_BYTES, TRIAL_GRACE_DAYS } from '@filone/shared';

import { applyTrialChange } from './extend-trial-apply.ts';
import { refuse } from './extend-trial-error.ts';
import { readBilling, readProfile, type BillingRow } from './extend-trial-rows.ts';

export {
  TRIAL_CHANGE_REFUSALS,
  TrialChangeRefused,
  type TrialChangeRefusal,
} from './extend-trial-error.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;
const REASON_MAX_LENGTH = 500;

/** How far past now a user-facing trial end may be set. */
export const MAX_TRIAL_EXTENSION_DAYS = 90;

/** Largest cap an operator may store. 100 TB, so a unit mistake still fits. */
export const MAX_TRIAL_CAP_BYTES = 100 * TB_BYTES;

export interface TrialChangeActor {
  id: string;
  email?: string;
}

/**
 * One request to change a trialing account.
 *
 * `newTrialEnd` and `extendDays` are mutually exclusive. Both optional fields
 * live on one interface because the Lambda and the script assemble them from
 * independent inputs, and the exclusion is checked when the request is read
 * rather than by a union a JSON object cannot prove.
 *
 * `dryRun` defaults to true: a write happens only when the caller passes false.
 * `storageCapBytes` and `egressCapBytes` are stored as `trialStorageLimitBytes`
 * and `trialEgressLimitBytes`.
 */
export interface ExtendTrialRequest {
  accountId: string;
  actor: TrialChangeActor;
  reason: string;
  dryRun?: boolean;
  newTrialEnd?: string;
  extendDays?: number;
  storageCapBytes?: number;
  egressCapBytes?: number;
}

/** The dates and caps an operator compares before applying a change. */
export interface TrialLimitSnapshot {
  subscriptionStatus: string;
  trialEndsAt: string;
  /** Stripe's `trial_end`, as an ISO timestamp. */
  stripeTrialEnd: string;
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
}

export interface ExtendTrialResult {
  before: TrialLimitSnapshot;
  after: TrialLimitSnapshot;
  /** False for a dry run and for a request that already matches the account. */
  applied: boolean;
}

/** The Stripe calls this flow makes. A real Stripe client satisfies it. */
export interface TrialStripe {
  subscriptions: {
    retrieve(id: string): Promise<{ status?: string | null; trial_end?: number | null }>;
    update(
      id: string,
      params: { trial_end: number; proration_behavior: 'none' },
      options?: { idempotencyKey?: string },
    ): Promise<unknown>;
  };
}

export interface ExtendTrialDeps {
  stripe: TrialStripe;
  dynamo: DynamoDBClient;
  billingTableName: string;
  userInfoTableName: string;
  now?: () => Date;
}

interface NormalizedRequest {
  accountId: string;
  actor: { id: string; email?: string };
  reason: string;
  dryRun: boolean;
  newTrialEnd?: string;
  extendDays?: number;
  storageCapBytes?: number;
  egressCapBytes?: number;
}

interface LoadedAccount {
  row: BillingRow;
  stripeTrialEndUnix: number | null;
}

interface Plan {
  before: TrialLimitSnapshot;
  after: TrialLimitSnapshot;
  differs: boolean;
  subscriptionId: string;
  currentTrialEndsAt: string;
  currentStorage?: number;
  currentEgress?: number;
  setTrialEnd: boolean;
  setStorage: boolean;
  setEgress: boolean;
  setStripe: boolean;
}

/**
 * Preview or apply a trial-length change and optional cap overrides.
 *
 * A dry run is the default. An apply updates Stripe, then the billing row,
 * re-reads the org to confirm it is still not being deleted, and only then
 * writes the audit record. Repeating an apply that already matches is a no-op.
 */
export async function extendTrial(
  request: ExtendTrialRequest,
  deps: ExtendTrialDeps,
): Promise<ExtendTrialResult> {
  const normalized = validateRequest(request);
  const account = await loadAccount(normalized.accountId, deps);
  const plan = planChange(normalized, account, deps.now?.() ?? new Date());
  if (normalized.dryRun || !plan.differs) {
    return { before: plan.before, after: plan.after, applied: false };
  }
  await applyTrialChange(normalized, plan, deps);
  return { before: plan.before, after: plan.after, applied: true };
}

function validateRequest(request: ExtendTrialRequest): NormalizedRequest {
  const accountId = requireAccount(request.accountId);
  const reason = requireReason(request.reason);
  const actor = requireActor(request.actor);
  const choice = requireTrialEndChoice(request);
  const storageCapBytes = optionalCap(request.storageCapBytes);
  const egressCapBytes = optionalCap(request.egressCapBytes);
  if (
    choice.newTrialEnd === undefined &&
    choice.extendDays === undefined &&
    storageCapBytes === undefined &&
    egressCapBytes === undefined
  ) {
    refuse('no_change', 'Nothing to change.');
  }
  return {
    accountId,
    actor,
    reason,
    dryRun: request.dryRun !== false,
    ...choice,
    ...(storageCapBytes !== undefined ? { storageCapBytes } : {}),
    ...(egressCapBytes !== undefined ? { egressCapBytes } : {}),
  };
}

function requireAccount(accountId: string | undefined): string {
  const id = accountId?.trim() ?? '';
  // A '#' would change which billing row the key names.
  if (!id || id.includes('#')) refuse('account_required', 'An account id is required.');
  return id;
}

function requireReason(reason: string | undefined): string {
  const trimmed = reason?.trim() ?? '';
  if (!trimmed || trimmed.length > REASON_MAX_LENGTH) {
    refuse('reason_required', 'A reason is required.');
  }
  return trimmed;
}

function requireActor(actor: TrialChangeActor | undefined): { id: string; email?: string } {
  const id = actor?.id?.trim() ?? '';
  if (!id) refuse('actor_required', 'An actor id is required.');
  const email = actor?.email?.trim();
  return email ? { id, email } : { id };
}

function requireTrialEndChoice(request: ExtendTrialRequest): {
  newTrialEnd?: string;
  extendDays?: number;
} {
  if (request.newTrialEnd !== undefined && request.extendDays !== undefined) {
    refuse('trial_end_conflict', 'Pass newTrialEnd or extendDays, not both.');
  }
  if (request.extendDays !== undefined)
    return { extendDays: requireExtendDays(request.extendDays) };
  if (request.newTrialEnd !== undefined)
    return { newTrialEnd: requireTimestamp(request.newTrialEnd) };
  return {};
}

function requireExtendDays(days: number): number {
  if (!Number.isSafeInteger(days) || days <= 0) {
    refuse('invalid_extend_days', 'extendDays must be a positive whole number of days.');
  }
  return days;
}

function requireTimestamp(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) refuse('invalid_trial_end', 'newTrialEnd must be an ISO-8601 timestamp.');
  return new Date(ms).toISOString();
}

function optionalCap(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TRIAL_CAP_BYTES) {
    refuse(
      'cap_out_of_bounds',
      `A trial cap must be an integer number of bytes from 1 through ${MAX_TRIAL_CAP_BYTES}.`,
    );
  }
  return value;
}

async function loadAccount(accountId: string, deps: ExtendTrialDeps): Promise<LoadedAccount> {
  const row = await readBilling(accountId, deps);
  if (!row) refuse('missing_billing_row', 'The org has no billing row.');
  assertRowEligible(row);
  const profile = await readProfile(accountId, deps);
  if (!profile) refuse('missing_profile', 'The org has no profile.');
  if (profile.deleting) refuse('deleting', 'The org is being deleted.');
  const subscription = await deps.stripe.subscriptions.retrieve(row.subscriptionId!);
  assertStripeEligible(subscription.status ?? '');
  return { row, stripeTrialEndUnix: subscription.trial_end ?? null };
}

function assertRowEligible(row: BillingRow): void {
  if (row.deletedAt) refuse('deleting', 'The org is being deleted.');
  if (row.subscriptionStatus === SubscriptionStatus.Manual) {
    refuse('manual_billing', 'The org is billed manually.');
  }
  if (row.subscriptionStatus === SubscriptionStatus.Canceled) {
    refuse('canceled', 'The subscription is canceled.');
  }
  if (row.subscriptionStatus !== SubscriptionStatus.Trialing) {
    refuse('not_trialing', 'The account is not trialing.');
  }
  if (!row.trialEndsAt) refuse('missing_trial_end', 'The billing row has no trial end.');
  if (!row.subscriptionId)
    refuse('missing_subscription', 'The billing row has no Stripe subscription.');
}

function assertStripeEligible(status: string): void {
  if (status === 'canceled') refuse('canceled', 'The Stripe subscription is canceled.');
  if (status !== 'trialing')
    refuse('stripe_not_trialing', 'The Stripe subscription is not trialing.');
}

function planChange(request: NormalizedRequest, account: LoadedAccount, now: Date): Plan {
  const currentTrialEndsAt = account.row.trialEndsAt!;
  const trialEndsAt = resolveUserFacingEnd(request, currentTrialEndsAt, now);
  const before = toSnapshot(account);
  const after = toAfter(account, trialEndsAt, request);
  const setTrialEnd = trialEndsAt !== currentTrialEndsAt;
  const setStorage = capChanges(request.storageCapBytes, account.row.trialStorageLimitBytes);
  const setEgress = capChanges(request.egressCapBytes, account.row.trialEgressLimitBytes);
  const setStripe = after.stripeTrialEnd !== before.stripeTrialEnd;
  return {
    before,
    after,
    differs: setTrialEnd || setStorage || setEgress || setStripe,
    subscriptionId: account.row.subscriptionId!,
    currentTrialEndsAt,
    ...(account.row.trialStorageLimitBytes !== undefined
      ? { currentStorage: account.row.trialStorageLimitBytes }
      : {}),
    ...(account.row.trialEgressLimitBytes !== undefined
      ? { currentEgress: account.row.trialEgressLimitBytes }
      : {}),
    setTrialEnd,
    setStorage,
    setEgress,
    setStripe,
  };
}

function capChanges(requested: number | undefined, current: number | undefined): boolean {
  return requested !== undefined && requested !== current;
}

function toSnapshot(account: LoadedAccount): TrialLimitSnapshot {
  const { row } = account;
  return {
    subscriptionStatus: row.subscriptionStatus ?? '',
    trialEndsAt: row.trialEndsAt ?? '',
    stripeTrialEnd:
      account.stripeTrialEndUnix === null
        ? ''
        : new Date(account.stripeTrialEndUnix * 1000).toISOString(),
    ...definedCaps(row.trialStorageLimitBytes, row.trialEgressLimitBytes),
  };
}

function toAfter(
  account: LoadedAccount,
  trialEndsAt: string,
  request: NormalizedRequest,
): TrialLimitSnapshot {
  const storage = request.storageCapBytes ?? account.row.trialStorageLimitBytes;
  const egress = request.egressCapBytes ?? account.row.trialEgressLimitBytes;
  return {
    subscriptionStatus: SubscriptionStatus.Trialing,
    trialEndsAt,
    stripeTrialEnd: graceIso(trialEndsAt),
    ...definedCaps(storage, egress),
  };
}

function definedCaps(
  storage: number | undefined,
  egress: number | undefined,
): Pick<TrialLimitSnapshot, 'trialStorageLimitBytes' | 'trialEgressLimitBytes'> {
  return {
    ...(storage !== undefined ? { trialStorageLimitBytes: storage } : {}),
    ...(egress !== undefined ? { trialEgressLimitBytes: egress } : {}),
  };
}

function resolveUserFacingEnd(request: NormalizedRequest, currentIso: string, now: Date): string {
  const next = requestedEnd(request, currentIso);
  const nextMs = Date.parse(next);
  const currentMs = Date.parse(currentIso);
  if (nextMs < currentMs) {
    refuse('would_shorten', 'The new trial end is earlier than the current trial end.');
  }
  const capMs = now.getTime() + MAX_TRIAL_EXTENSION_DAYS * DAY_MS;
  if (nextMs > currentMs && nextMs > capMs) {
    refuse(
      'extension_too_long',
      `The new trial end is more than ${MAX_TRIAL_EXTENSION_DAYS} days from now.`,
    );
  }
  return next;
}

function requestedEnd(request: NormalizedRequest, currentIso: string): string {
  if (request.newTrialEnd !== undefined) return request.newTrialEnd;
  if (request.extendDays !== undefined) {
    return new Date(Date.parse(currentIso) + request.extendDays * DAY_MS).toISOString();
  }
  return currentIso;
}

/** Stripe's trial_end: the user-facing instant plus the grace period, in unix seconds. */
function graceUnix(userFacingIso: string): number {
  return Math.floor(Date.parse(userFacingIso) / 1000) + TRIAL_GRACE_DAYS * DAY_SECONDS;
}

function graceIso(userFacingIso: string): string {
  return new Date(graceUnix(userFacingIso) * 1000).toISOString();
}
