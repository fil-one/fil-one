// The billing-row write that moves an org onto manual billing, or back off it,
// decided from the row the script read. The runner is ../set-manual-billing.ts.

import { ConditionalCheckFailedException, type AttributeValue } from '@aws-sdk/client-dynamodb';
import {
  ContractBillingWriteUnknown,
  buildContractBillingRowUpdate,
  commitContractBillingRow,
} from '@filone/backend/src/lib/contract-conversion-commit.ts';
import {
  ContractSubscriptionRefusal,
  contractCommitRefusalMessage,
  contractSubscriptionRefusalMessage,
  isContractSubscriptionId,
  verifyContractSubscription,
  type ContractBillingRowUpdate,
  type ContractOpenInvoice,
  type ContractSubscriptionDeps,
  type VerifiedContractSubscription,
} from '@filone/backend/src/lib/contract-conversion.ts';
import { BillingMode, PAID_GRACE_DAYS, SubscriptionStatus } from '@filone/shared';

import {
  CONTRACT_FINGERPRINT_MISMATCH,
  CONTRACT_FINGERPRINT_REQUIRED,
  describeContractChange,
  findContractReplacementRefusal,
  fingerprintContractConversion,
} from './contract-operator.ts';
import { describeOpenInvoices, formatInvoiceAmount } from './invoice-amount.ts';
import { DELETING_ORG_TENANT_MESSAGE } from './tenant-unlock.ts';

export {
  CONTRACT_FINGERPRINT_MISMATCH,
  CONTRACT_FINGERPRINT_REQUIRED,
  describeContractChange,
  findContractReplacementRefusal,
  fingerprintContractConversion,
};

export type ManualBillingMode = 'set' | 'revert';

export interface ManualBillingPlan {
  update: {
    UpdateExpression: string;
    ConditionExpression: string;
    ExpressionAttributeValues: Record<string, AttributeValue>;
  };
  /** What the operator has to do by hand after the write. */
  warnings: string[];
  /**
   * After the row write, set every provisioned tenant active. A contract
   * conversion does this: the row no longer asks a job to lock the account,
   * and a lock left from grace or a trial would keep the customer out.
   */
  unlockTenants: boolean;
}

/** The plan, or why there is none. */
export type Result<T> = { ok: true; value: T } | { ok: false; refusal: string };

const DAY_MS = 24 * 60 * 60 * 1000;

// Statuses that may have write-locked or disabled the org's tenants.
const LOCKING_STATUSES: ReadonlySet<string> = new Set([
  SubscriptionStatus.GracePeriod,
  SubscriptionStatus.Canceled,
]);

/**
 * The write for `mode`, conditioned on the status the script read, so a Stripe
 * event or a live request that changed the row in between refuses it.
 *
 * Reverting starts the paid grace period a lapsed subscription gets: the
 * enforcer then write-locks the tenants and disables them when it ends, and the
 * customer can pay by card to keep the account in the meantime. A row marked
 * `billingMode=contract` is refused, so a contract is never moved into grace.
 */
export function planManualBilling({
  mode,
  row,
  now,
}: {
  mode: ManualBillingMode;
  row:
    | {
        subscriptionStatus?: SubscriptionStatus;
        billingMode?: string;
      }
    | undefined;
  now: Date;
}): Result<ManualBillingPlan> {
  if (!row) return { ok: false, refusal: 'The org has no billing row.' };
  if (mode === 'revert') return planRevert(row, now);
  const from = row.subscriptionStatus;

  const expected = expectedStatus(from);

  if (from === SubscriptionStatus.Manual) {
    return { ok: false, refusal: 'The org is already billed manually.' };
  }

  return {
    ok: true,
    value: {
      update: {
        UpdateExpression:
          'SET subscriptionStatus = :to, updatedAt = :now ' +
          'REMOVE gracePeriodEndsAt, canceledAt, lastPaymentFailedAt, billingMode',
        ConditionExpression: expected.condition,
        ExpressionAttributeValues: {
          ':to': { S: SubscriptionStatus.Manual },
          ...expected.values,
          ':now': { S: now.toISOString() },
        },
      },
      warnings:
        from && LOCKING_STATUSES.has(from)
          ? [
              `The org was ${from}, so its tenants may be write-locked or disabled. ` +
                'This script does not unlock them.',
            ]
          : [],
      unlockTenants: false,
    },
  };
}

/**
 * The meter event the stage's usage worker reports.
 *
 * The shell value is not the source. When the operator set one, it has to
 * equal the deployed value. The name the check uses is the deployed one.
 */
export function resolveStageMeterEventName(
  deployed: string | undefined,
  shell: string | undefined,
): { ok: true; meterEventName: string } | { ok: false; refusal: string } {
  const stageMeter = deployed?.trim() ?? '';
  if (!stageMeter) {
    return { ok: false, refusal: 'The stage usage worker has no STRIPE_METER_EVENT_NAME.' };
  }
  const shellMeter = shell?.trim() ?? '';
  if (shellMeter && shellMeter !== stageMeter) {
    return {
      ok: false,
      refusal:
        `STRIPE_METER_EVENT_NAME in the shell is "${shellMeter}", ` +
        `and the stage usage worker has "${stageMeter}".`,
    };
  }
  return { ok: true, meterEventName: stageMeter };
}

/**
 * Why `--contract` cannot ask Stripe yet.
 *
 * A subscription id that is not `sub_...`, and a missing meter name, are
 * operator input rather than a Stripe answer. The script checks this before
 * it reads the stage's Stripe secret. The meter name is the stage's, already
 * resolved by {@link resolveStageMeterEventName}.
 */
export function requireContractConversionInput(
  subscriptionId: string | undefined,
  meterEventName: string | undefined,
): { ok: true; subscriptionId: string; meterEventName: string } | { ok: false; refusal: string } {
  const id = subscriptionId?.trim() ?? '';
  if (!isContractSubscriptionId(id)) {
    return {
      ok: false,
      refusal: contractSubscriptionRefusalMessage(
        ContractSubscriptionRefusal.InvalidSubscriptionId,
      ),
    };
  }
  const meter = meterEventName?.trim() ?? '';
  if (!meter) return { ok: false, refusal: 'STRIPE_METER_EVENT_NAME is not set.' };
  return { ok: true, subscriptionId: id, meterEventName: meter };
}

export type ContractConversionResult =
  | {
      ok: true;
      executed: boolean;
      update: ContractBillingRowUpdate;
      openInvoices: ContractOpenInvoice[];
      stripeCustomerId: string;
      stripeStatus: string;
      subscriptionId: string;
      /** Exact stored subscription id, when the row had one. */
      seenSubscriptionId?: string;
      /** Exact stored status, when the row had one. */
      subscriptionStatus?: string;
      /** Exact stored billing mode, when the row had one. */
      billingMode?: string;
      /** The fingerprint of this check. `--execute` has to pass it back. */
      fingerprint: string;
    }
  | {
      ok: false;
      written: false;
      refusal: string;
      /** Exact stored subscription id, `(none)` when the row had none, or `(unavailable)`. */
      storedSubscription: string;
      /** The subscription the operator named, or `(unavailable)`. */
      targetSubscription: string;
    }
  | { ok: false; written: true; failure: unknown }
  | { ok: false; written: 'unknown'; failure: unknown };

/**
 * Checks that the subscription belongs to the billing row, and writes only
 * when `execute` is set and the operator confirmed this process's check.
 *
 * A dry run stops after the check and returns a fingerprint of what it
 * verified. Execute refuses unless `--confirmed` is that fingerprint for the
 * fresh check, so a row another process converted after the dry run is not
 * overwritten. It also refuses a row that is already a contract on a
 * different subscription unless `--replace-subscription` is that stored id.
 * It then calls `commitContractBillingRow`, which runs the check again and
 * refuses when that check does not match, then writes the billing row and the
 * profile fence in one transaction.
 *
 * Tenants are unlocked only after that transaction returns. The unlock is
 * `setOrgTenantsActive`, which reads the profile again and does not set
 * tenants active when the org is deleting or the profile is gone. The write
 * does not tag Stripe. Invoices are returned for the preview and are not
 * voided, deleted, or marked uncollectible.
 *
 * A throw from the `TransactWriteItems` send is `written: 'unknown'`. A throw
 * from the re-check, before that send, is `written: false`. A cancelled
 * transaction is a refusal and was not written. An unlock or formatting throw
 * after the commit returns is `written: true`.
 */
export async function runContractConversion(input: {
  execute: boolean;
  stage: string;
  orgId: string;
  subscriptionId: string | undefined;
  meterEventName: string | undefined;
  /** The fingerprint a dry run printed. Required when `execute` is set. */
  confirmedFingerprint?: string;
  /** The stored subscription id, when replacing a contract on a different one. */
  replaceSubscriptionId?: string;
  now: Date;
  deps: ContractSubscriptionDeps;
  unlockTenants: () => Promise<void>;
}): Promise<ContractConversionResult> {
  const ready = requireContractConversionInput(input.subscriptionId, input.meterEventName);
  if (!ready.ok) {
    return {
      ok: false,
      written: false,
      refusal: ready.refusal,
      ...idsBeforeVerification(input.subscriptionId),
    };
  }

  const preview = await checkedSubscription(input.orgId, ready, input.deps);
  if (!preview.ok) {
    return {
      ok: false,
      written: false,
      refusal: preview.refusal,
      storedSubscription: '(unavailable)',
      targetSubscription: ready.subscriptionId,
    };
  }
  const blocked = blockedContractWrite(preview.verified, input);
  if (blocked) {
    return { ok: false, written: false, refusal: blocked, ...idsFromVerified(preview.verified) };
  }
  const shown = shownSubscription(preview.verified, input.stage, input.now, false);
  if (!input.execute) return shown;

  try {
    return await commitConfirmedContract(preview.verified, ready, input);
  } catch (failure) {
    if (failure instanceof ContractBillingWriteUnknown) {
      return { ok: false, written: 'unknown', failure: failure.cause ?? failure };
    }
    return {
      ok: false,
      written: false,
      refusal: `${sanitizeOperatorError(failure)} The check failed before the write.`,
      ...idsFromVerified(preview.verified),
    };
  }
}

function idsFromVerified(verified: VerifiedContractSubscription): {
  storedSubscription: string;
  targetSubscription: string;
} {
  return {
    storedSubscription: verified.seenSubscriptionId ?? '(none)',
    targetSubscription: verified.subscriptionId,
  };
}

function idsBeforeVerification(subscriptionId: string | undefined): {
  storedSubscription: string;
  targetSubscription: string;
} {
  const target = subscriptionId?.trim() ?? '';
  return {
    storedSubscription: '(unavailable)',
    targetSubscription: target || '(unavailable)',
  };
}

function blockedContractWrite(
  verified: VerifiedContractSubscription,
  input: {
    execute: boolean;
    stage: string;
    confirmedFingerprint?: string;
    replaceSubscriptionId?: string;
  },
): string | undefined {
  if (input.execute) {
    const confirmed = input.confirmedFingerprint?.trim() ?? '';
    if (!confirmed) return CONTRACT_FINGERPRINT_REQUIRED;
    const fresh = fingerprintContractConversion({ stage: input.stage, ...verified });
    if (confirmed !== fresh) return CONTRACT_FINGERPRINT_MISMATCH;
  }
  return findContractReplacementRefusal(verified, input.replaceSubscriptionId);
}

async function commitConfirmedContract(
  verified: VerifiedContractSubscription,
  ready: { subscriptionId: string; meterEventName: string },
  input: {
    stage: string;
    orgId: string;
    now: Date;
    deps: ContractSubscriptionDeps;
    unlockTenants: () => Promise<void>;
  },
): Promise<ContractConversionResult> {
  const written = await commitContractBillingRow(
    verified,
    {
      orgId: input.orgId,
      subscriptionId: ready.subscriptionId,
      meterEventName: ready.meterEventName,
    },
    { ...input.deps, now: input.now },
  );
  if (!written.ok) {
    return {
      ok: false,
      written: false,
      refusal: contractCommitRefusalMessage(written.reason),
      ...idsFromVerified(verified),
    };
  }
  try {
    await input.unlockTenants();
  } catch (failure) {
    return { ok: false, written: true, failure };
  }
  try {
    return {
      ...shownSubscription(verified, input.stage, input.now, true),
      openInvoices: written.openInvoices,
    };
  } catch (failure) {
    return { ok: false, written: true, failure };
  }
}

function shownSubscription(
  verified: VerifiedContractSubscription,
  stage: string,
  now: Date,
  executed: boolean,
): Extract<ContractConversionResult, { ok: true }> {
  return {
    ok: true,
    executed,
    update: buildContractBillingRowUpdate(verified, now),
    openInvoices: verified.openInvoices,
    stripeCustomerId: verified.stripeCustomerId,
    stripeStatus: verified.stripeStatus,
    subscriptionId: verified.subscriptionId,
    ...(verified.seenSubscriptionId !== undefined
      ? { seenSubscriptionId: verified.seenSubscriptionId }
      : {}),
    ...(verified.subscriptionStatus !== undefined
      ? { subscriptionStatus: verified.subscriptionStatus }
      : {}),
    ...(verified.billingMode !== undefined ? { billingMode: verified.billingMode } : {}),
    fingerprint: fingerprintContractConversion({ stage, ...verified }),
  };
}

async function checkedSubscription(
  orgId: string,
  ready: { subscriptionId: string; meterEventName: string },
  deps: ContractSubscriptionDeps,
): Promise<{ ok: true; verified: VerifiedContractSubscription } | { ok: false; refusal: string }> {
  const verified = await verifyContractSubscription(
    { orgId, subscriptionId: ready.subscriptionId, meterEventName: ready.meterEventName },
    deps,
  );
  if (!verified.ok) {
    return { ok: false, refusal: contractSubscriptionRefusalMessage(verified.reason) };
  }
  return { ok: true, verified };
}

/**
 * Apply a plan. A dry run writes nothing. A contract conversion unlocks
 * tenants only after the row write, so a refused write leaves the lock as it was.
 */
/**
 * What to print when `--execute` throws.
 *
 * A failure before the billing write is the old refusal: nothing was written.
 * Any failure after that write, including a conditional check or an AWS error
 * while unlocking, says the row was written, that tenants may still be locked,
 * and the exact command that finishes the unlock.
 */
export function manualBillingExecuteFailure(
  err: unknown,
  input: { stage: string; orgId: string; rowWritten: boolean; mode: ManualBillingMode },
): string[] | undefined {
  if (input.rowWritten) {
    const detail = sanitizeOperatorError(err);
    const followUp = isDeletingOrgUnlockFailure(err)
      ? billingRowWrittenWhileDeletingMessage()
      : billingRowWrittenMessage(input.stage, input.orgId);
    return [detail, followUp];
  }
  if (!(err instanceof ConditionalCheckFailedException)) return undefined;
  return [
    input.mode === 'revert'
      ? 'Refused: the billing row changed since it was read. A contract mark may have been added, or account teardown may have scrubbed it. Nothing was written.'
      : 'Refused: the row changed since it was read, or account teardown has scrubbed it. Nothing was written.',
  ];
}

function billingRowWrittenMessage(stage: string, orgId: string): string {
  return (
    'The billing row was updated. Tenants may still be locked. ' +
    `Re-run ./bin/unlock-tenants.ts --stage ${stage} --org-id ${orgId} --execute.`
  );
}

/**
 * The row was written and the unlock then stopped because the org is deleting.
 *
 * `unlock-tenants.ts` uses the same deletion guard, so telling the operator to
 * re-run it would fail the same way.
 */
function billingRowWrittenWhileDeletingMessage(): string {
  return (
    'The billing row was updated. Tenants were not changed because the org is being deleted, or has no profile. ' +
    'unlock-tenants.ts uses that same deletion guard, so re-running it will not set tenants active.'
  );
}

export function isDeletingOrgUnlockFailure(err: unknown): boolean {
  return err instanceof Error && err.message.includes(DELETING_ORG_TENANT_MESSAGE);
}

/**
 * What the contract path prints for a result that did not finish.
 *
 * `written: false` is a refusal or a re-check failure before the transaction.
 * `written: 'unknown'` is only a `TransactWriteItems` send that did not come
 * back as a refusal. `written: true` is a row that was written, including when
 * the unlock or the output formatting then failed.
 */
export function formatContractRunFailure(
  result: Exclude<ContractConversionResult, { ok: true }>,
  input: { stage: string; orgId: string },
): string {
  if (result.written === 'unknown') {
    return (
      `${sanitizeOperatorError(result.failure)} ` +
      'The write outcome is unknown. Check the billing row before running this again.'
    );
  }
  if (result.written) {
    const lines = manualBillingExecuteFailure(result.failure, {
      stage: input.stage,
      orgId: input.orgId,
      rowWritten: true,
      mode: 'set',
    });
    return lines?.join('\n') ?? formatContractExecuteError(result.failure, true);
  }
  return `Refused: ${result.refusal} Nothing was written.${subscriptionIdLines(result)}`;
}

function subscriptionIdLines(result: {
  storedSubscription: string;
  targetSubscription: string;
}): string {
  return (
    `\n  stored subscription: ${result.storedSubscription}` +
    `\n  target subscription: ${result.targetSubscription}`
  );
}

/**
 * A throw from the script's contract path.
 *
 * `rowCommitted` is set only after `commitContractBillingRow` has returned ok,
 * so a formatting error after that still says the row was written.
 */
export function formatContractExecuteError(err: unknown, rowCommitted: boolean): string {
  if (rowCommitted) {
    return `${sanitizeOperatorError(err)} The billing row was updated. The output failed after the write.`;
  }
  return formatContractThrown(err);
}

/** A stage lookup, before any billing or tenant write. */
export function formatStageLookupFailure(err: unknown): string {
  return `Could not read the stage before any write. ${sanitizeOperatorError(err)} Nothing was written.`;
}

/** A throw from before the transaction. The billing row was not written. */
export function formatContractThrown(err: unknown): string {
  return `${sanitizeOperatorError(err)} Nothing was written.`;
}

/** A short message. Stripe keys and request dumps are not operator output. */
export function sanitizeOperatorError(err: unknown): string {
  const raw = err instanceof Error ? err.message : '';
  const cleaned = raw
    .replace(/[sr]k_(?:live|test)_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return cleaned || 'The service returned an unexpected error.';
}

export async function runManualBillingUpdate({
  execute,
  plan,
  write,
  unlockTenants,
}: {
  execute: boolean;
  plan: ManualBillingPlan;
  write: () => Promise<void>;
  unlockTenants: () => Promise<void>;
}): Promise<void> {
  if (!execute) return;
  await write();
  if (plan.unlockTenants) await unlockTenants();
}

function planRevert(
  row: { subscriptionStatus?: SubscriptionStatus; billingMode?: string },
  now: Date,
): Result<ManualBillingPlan> {
  if (row.billingMode === BillingMode.Contract) {
    return {
      ok: false,
      refusal:
        'Cannot revert a contract into the grace period. The row stays billed manually until a person changes it.',
    };
  }
  const from = row.subscriptionStatus;
  if (from !== SubscriptionStatus.Manual) {
    return {
      ok: false,
      refusal: `The org is not billed manually (it is ${from ?? 'without a status'}).`,
    };
  }
  const expected = expectedStatus(from);
  const mark = unchangedContractMark(row.billingMode);
  return {
    ok: true,
    value: {
      update: {
        UpdateExpression:
          'SET subscriptionStatus = :to, canceledAt = :now, gracePeriodEndsAt = :grace, updatedAt = :now REMOVE billingMode',
        ConditionExpression: `${expected.condition} AND ${mark.condition}`,
        ExpressionAttributeValues: {
          ':to': { S: SubscriptionStatus.GracePeriod },
          ...expected.values,
          ...mark.values,
          ':now': { S: now.toISOString() },
          ':grace': { S: new Date(now.getTime() + PAID_GRACE_DAYS * DAY_MS).toISOString() },
        },
      },
      warnings: [],
      unlockTenants: false,
    },
  };
}

/**
 * The contract mark must still be what this run read.
 *
 * A concurrent `--contract` otherwise matches `subscriptionStatus = manual`
 * and this revert would clear the mark and start grace. No mark on the read
 * requires the attribute to still be absent. A mark that was read must still
 * be that value, or already gone.
 */
function unchangedContractMark(billingMode: string | undefined): {
  condition: string;
  values: Record<string, AttributeValue>;
} {
  if (!billingMode) {
    return { condition: 'attribute_not_exists(billingMode)', values: {} };
  }
  return {
    condition: '(attribute_not_exists(billingMode) OR billingMode = :seenBillingMode)',
    values: { ':seenBillingMode': { S: billingMode } },
  };
}

function expectedStatus(from: string | undefined): {
  condition: string;
  values: Record<string, AttributeValue>;
} {
  // attribute_exists(pk) keeps the write from creating a row deleted since the
  // read, and attribute_not_exists(deletedAt) from changing one that account
  // teardown has scrubbed, the fence the runtime writers apply.
  const fence = 'attribute_exists(pk) AND attribute_not_exists(deletedAt)';
  return from
    ? { condition: `${fence} AND subscriptionStatus = :from`, values: { ':from': { S: from } } }
    : { condition: `${fence} AND attribute_not_exists(subscriptionStatus)`, values: {} };
}

export { describeOpenInvoices, formatInvoiceAmount };
