// Extending a trial, and optionally overriding its storage and egress caps.
//
// The caller names the user-facing trial end — the instant stored as
// `trialEndsAt`. Stripe's `trial_end` is that instant plus the 7-day grace
// period, with no proration, matching the trial a new account is given. The
// previous script stored the same instant in both places and so dropped the
// grace period on Stripe's side.
//
// A cap-only change does not call Stripe. A change that would move Stripe's
// `trial_end` earlier is refused, including when someone has already set that
// date further out by hand.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GB_BYTES, SubscriptionStatus, TB_BYTES, TRIAL_GRACE_DAYS } from '@filone/shared';

import { applyTrialChange } from './extend-trial-apply.ts';
import { TrialChangeRefused, refuse, type TrialChangeRefusal } from './extend-trial-error.ts';
import { readBilling, readProfile, type BillingRow } from './extend-trial-rows.ts';

export {
  TRIAL_CHANGE_REFUSALS,
  TrialChangeRefused,
  type TrialChangeRefusal,
} from './extend-trial-error.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;
const REASON_MAX_LENGTH = 500;
const REQUEST_ID_MAX_LENGTH = 200;

/**
 * A timestamp with an explicit zone. `Date.parse` accepts `2026-07-15` and
 * `2026-07-15T00:00:00`, and those two are not the same instant in every zone.
 */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** How far past now a user-facing trial end may be set. */
export const MAX_TRIAL_EXTENSION_DAYS = 90;

/** Smallest cap an operator may store. 1 GB, so a unit mistake cannot land as a handful of bytes. */
export const MIN_TRIAL_CAP_BYTES = GB_BYTES;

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
 * and `trialEgressLimitBytes`. `null` removes that override.
 */
export interface ExtendTrialRequest {
  accountId: string;
  actor: TrialChangeActor;
  reason: string;
  /** Correlates the Stripe call and the audit row. One id per attempt. */
  requestId: string;
  dryRun?: boolean;
  newTrialEnd?: string;
  extendDays?: number;
  storageCapBytes?: number | null;
  egressCapBytes?: number | null;
}

/** The dates and caps an operator compares before applying a change. */
export interface TrialLimitSnapshot {
  subscriptionStatus: string;
  trialEndsAt: string;
  /** Stripe's `trial_end`, as an ISO timestamp. Empty when Stripe has none. */
  stripeTrialEnd: string;
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
}

export interface TrialChangeApplied {
  ok: true;
  before: TrialLimitSnapshot;
  after: TrialLimitSnapshot;
  /** False for a dry run and for a request that already matches the account. */
  applied: boolean;
}

export interface TrialChangeRejected {
  ok: false;
  code: TrialChangeRefusal;
  message: string;
}

export type ExtendTrialOutcome = TrialChangeApplied | TrialChangeRejected;

/** The Stripe calls this flow makes. A real Stripe client satisfies it. */
export interface TrialStripe {
  subscriptions: {
    retrieve(id: string): Promise<{
      status?: string | null;
      trial_end?: number | null;
      cancel_at_period_end?: boolean | null;
    }>;
    update(
      id: string,
      params: { trial_end: number; proration_behavior: 'none' },
      options?: { idempotencyKey?: string },
    ): Promise<{ trial_end?: number | null }>;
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
  requestId: string;
  dryRun: boolean;
  newTrialEnd?: string;
  extendDays?: number;
  storageCapBytes?: number | null;
  egressCapBytes?: number | null;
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
  clearStorage: boolean;
  clearEgress: boolean;
  setStripe: boolean;
  stripeTrialEndUnix: number;
}

/**
 * Preview or apply a trial-length change and optional cap overrides.
 *
 * A dry run is the default. An apply updates Stripe only when its `trial_end`
 * moves forward, then writes the billing row and the audit row in one
 * transaction. A refusal is `{ ok: false, code }`. Anything else still throws.
 */
export async function extendTrial(
  request: ExtendTrialRequest,
  deps: ExtendTrialDeps,
): Promise<ExtendTrialOutcome> {
  try {
    const normalized = validateRequest(request);
    const account = await loadAccount(normalized.accountId, deps);
    const plan = planChange(normalized, account, deps.now?.() ?? new Date());
    if (normalized.dryRun || !plan.differs) {
      return { ok: true, before: plan.before, after: plan.after, applied: false };
    }
    await applyTrialChange(normalized, plan, deps);
    return { ok: true, before: plan.before, after: plan.after, applied: true };
  } catch (err) {
    if (err instanceof TrialChangeRefused)
      return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

function validateRequest(request: ExtendTrialRequest): NormalizedRequest {
  const accountId = requireAccount(request.accountId);
  const reason = requireReason(request.reason);
  const actor = requireActor(request.actor);
  const requestId = requireRequestId(request.requestId);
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
    requestId,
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
  if (!trimmed) refuse('reason_required', 'A reason is required.');
  if (trimmed.length > REASON_MAX_LENGTH) {
    refuse('reason_too_long', `A reason must be ${REASON_MAX_LENGTH} characters or fewer.`);
  }
  return trimmed;
}

function requireActor(actor: TrialChangeActor | undefined): { id: string; email?: string } {
  const id = actor?.id?.trim() ?? '';
  if (!id) refuse('actor_required', 'An actor id is required.');
  const email = actor?.email?.trim();
  return email ? { id, email } : { id };
}

function requireRequestId(requestId: string | undefined): string {
  const id = requestId?.trim() ?? '';
  if (!id || id.length > REQUEST_ID_MAX_LENGTH)
    refuse('request_required', 'A request id is required.');
  return id;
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
  const ms = zonedInstant(value);
  if (ms === undefined) {
    refuse('invalid_trial_end', 'newTrialEnd must be an ISO-8601 timestamp with a time zone.');
  }
  return new Date(ms).toISOString();
}

function optionalCap(value: number | null | undefined): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Number.isSafeInteger(value) || value < MIN_TRIAL_CAP_BYTES || value > MAX_TRIAL_CAP_BYTES) {
    refuse(
      'cap_out_of_bounds',
      `A trial cap must be an integer number of bytes from ${MIN_TRIAL_CAP_BYTES} through ${MAX_TRIAL_CAP_BYTES}, or null to clear it.`,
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
  assertStripeEligible(subscription);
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
  if (zonedInstant(row.trialEndsAt) === undefined) {
    refuse(
      'invalid_trial_end',
      'The stored trial end is not an ISO-8601 timestamp with a time zone.',
    );
  }
  if (!row.subscriptionId)
    refuse('missing_subscription', 'The billing row has no Stripe subscription.');
}

function assertStripeEligible(subscription: {
  status?: string | null;
  cancel_at_period_end?: boolean | null;
}): void {
  const status = subscription.status ?? '';
  if (status === 'canceled') refuse('canceled', 'The Stripe subscription is canceled.');
  if (status !== 'trialing')
    refuse('stripe_not_trialing', 'The Stripe subscription is not trialing.');
  if (subscription.cancel_at_period_end === true) {
    refuse('cancel_scheduled', 'The Stripe subscription is set to cancel at the end of the trial.');
  }
}

function planChange(request: NormalizedRequest, account: LoadedAccount, now: Date): Plan {
  const currentTrialEndsAt = account.row.trialEndsAt!;
  const touchesTrialEnd = request.newTrialEnd !== undefined || request.extendDays !== undefined;
  const trialEndsAt = resolveUserFacingEnd(request, currentTrialEndsAt, now);
  const targetStripeUnix = graceUnix(trialEndsAt);
  if (
    touchesTrialEnd &&
    account.stripeTrialEndUnix !== null &&
    targetStripeUnix < account.stripeTrialEndUnix
  ) {
    refuse('would_shorten', "Stripe's trial_end would move earlier than it is now.");
  }
  const before = toSnapshot(account);
  const storage = capIntent(request.storageCapBytes, account.row.trialStorageLimitBytes);
  const egress = capIntent(request.egressCapBytes, account.row.trialEgressLimitBytes);
  const setStripe = touchesTrialEnd && targetStripeUnix !== account.stripeTrialEndUnix;
  const after = toAfter({ account, trialEndsAt, storage, egress, touchesTrialEnd });
  const setTrialEnd = trialEndsAt !== currentTrialEndsAt;
  return {
    before,
    after,
    differs: setTrialEnd || storage.changes || egress.changes || setStripe,
    subscriptionId: account.row.subscriptionId!,
    currentTrialEndsAt,
    ...(account.row.trialStorageLimitBytes !== undefined
      ? { currentStorage: account.row.trialStorageLimitBytes }
      : {}),
    ...(account.row.trialEgressLimitBytes !== undefined
      ? { currentEgress: account.row.trialEgressLimitBytes }
      : {}),
    setTrialEnd,
    setStorage: storage.action === 'set',
    setEgress: egress.action === 'set',
    clearStorage: storage.action === 'clear',
    clearEgress: egress.action === 'clear',
    setStripe,
    stripeTrialEndUnix: targetStripeUnix,
  };
}

interface CapIntent {
  action: 'set' | 'clear' | 'keep';
  changes: boolean;
  next: number | undefined;
}

function capIntent(requested: number | null | undefined, current: number | undefined): CapIntent {
  if (requested === undefined || (requested === null && current === undefined)) {
    return { action: 'keep', changes: false, next: current };
  }
  if (requested === null) return { action: 'clear', changes: true, next: undefined };
  if (requested === current) return { action: 'keep', changes: false, next: current };
  return { action: 'set', changes: true, next: requested };
}

function toSnapshot(account: LoadedAccount): TrialLimitSnapshot {
  const { row } = account;
  return {
    subscriptionStatus: row.subscriptionStatus ?? '',
    trialEndsAt: row.trialEndsAt ?? '',
    stripeTrialEnd: stripeIso(account.stripeTrialEndUnix),
    ...definedCaps(row.trialStorageLimitBytes, row.trialEgressLimitBytes),
  };
}

function toAfter(change: {
  account: LoadedAccount;
  trialEndsAt: string;
  storage: CapIntent;
  egress: CapIntent;
  touchesTrialEnd: boolean;
}): TrialLimitSnapshot {
  return {
    subscriptionStatus: SubscriptionStatus.Trialing,
    trialEndsAt: change.trialEndsAt,
    stripeTrialEnd: change.touchesTrialEnd
      ? graceIso(change.trialEndsAt)
      : stripeIso(change.account.stripeTrialEndUnix),
    ...definedCaps(change.storage.next, change.egress.next),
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
  const nextMs = zonedInstant(next);
  const currentMs = zonedInstant(currentIso);
  if (nextMs === undefined || currentMs === undefined) {
    refuse('invalid_trial_end', 'The trial end is not an ISO-8601 timestamp with a time zone.');
  }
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
    const currentMs = zonedInstant(currentIso);
    if (currentMs === undefined) {
      refuse(
        'invalid_trial_end',
        'The stored trial end is not an ISO-8601 timestamp with a time zone.',
      );
    }
    return new Date(currentMs + request.extendDays * DAY_MS).toISOString();
  }
  return currentIso;
}

function stripeIso(unix: number | null): string {
  return unix === null ? '' : new Date(unix * 1000).toISOString();
}

/** Stripe's trial_end: the user-facing instant plus the grace period, in unix seconds. */
function graceUnix(userFacingIso: string): number {
  const ms = zonedInstant(userFacingIso);
  if (ms === undefined) {
    refuse('invalid_trial_end', 'The trial end is not an ISO-8601 timestamp with a time zone.');
  }
  return Math.floor(ms / 1000) + TRIAL_GRACE_DAYS * DAY_SECONDS;
}

function graceIso(userFacingIso: string): string {
  return new Date(graceUnix(userFacingIso) * 1000).toISOString();
}

function zonedInstant(value: string): number | undefined {
  if (!ZONED_ISO.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}
