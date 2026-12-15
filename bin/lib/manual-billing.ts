// The billing-row write that moves an org onto manual billing, or back off it,
// decided from the row the script read. The runner is ../set-manual-billing.ts.

import { ConditionalCheckFailedException, type AttributeValue } from '@aws-sdk/client-dynamodb';
import {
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
    }
  | { ok: false; written: false; refusal: string }
  | { ok: false; written: true; failure: unknown };

/**
 * Checks that the subscription belongs to the billing row, and writes only
 * when `execute` is set.
 *
 * A dry run stops after the check. Execute calls `commitContractBillingRow`,
 * which runs the check again and refuses when that check does not match the
 * first, then writes both the billing row and the profile fence in one
 * transaction. Tenants are unlocked only after that. The write does not tag
 * Stripe. Invoices are returned for the preview and are not voided, deleted,
 * or marked uncollectible.
 */
export async function runContractConversion(input: {
  execute: boolean;
  orgId: string;
  subscriptionId: string | undefined;
  meterEventName: string | undefined;
  now: Date;
  deps: ContractSubscriptionDeps;
  unlockTenants: () => Promise<void>;
}): Promise<ContractConversionResult> {
  const ready = requireContractConversionInput(input.subscriptionId, input.meterEventName);
  if (!ready.ok) return { ok: false, written: false, refusal: ready.refusal };

  const preview = await checkedSubscription(input.orgId, ready, input.deps);
  if (!preview.ok) return { ok: false, written: false, refusal: preview.refusal };
  const shown = shownSubscription(preview.verified, input.now, false);
  if (!input.execute) return shown;

  const written = await commitContractBillingRow(
    preview.verified,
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
    };
  }

  try {
    await input.unlockTenants();
  } catch (failure) {
    return { ok: false, written: true, failure };
  }
  return {
    ...shownSubscription(preview.verified, input.now, true),
    openInvoices: written.openInvoices,
  };
}

function shownSubscription(
  verified: VerifiedContractSubscription,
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
    const detail =
      err instanceof Error && err.message !== '' ? err.message : 'Tenant unlock failed.';
    return [detail, billingRowWrittenMessage(input.stage, input.orgId)];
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

/**
 * Stripe's minor-unit exponent. Most currencies use 2. The zero-decimal and
 * three-decimal sets are the ones Stripe bills that way. Anything else uses 2.
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);
const CURRENCY_SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥' };

/** `2500` USD is `$25.00 USD`. The amount argument is minor units. */
export function formatInvoiceAmount(amountMinor: number, currency: string): string {
  const code = currency.trim().toUpperCase();
  const digits = THREE_DECIMAL_CURRENCIES.has(code) ? 3 : ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const negative = amountMinor < 0;
  const abs = Math.abs(Math.trunc(amountMinor));
  const scale = 10 ** digits;
  const whole = Math.trunc(abs / scale);
  const fraction = digits === 0 ? '' : `.${String(abs % scale).padStart(digits, '0')}`;
  const symbol = CURRENCY_SYMBOLS[code] ?? '';
  return `${negative ? '-' : ''}${symbol}${whole}${fraction} ${code}`;
}

/** Lines the operator sees. Amounts are major units. Nothing here changes an invoice. */
export function describeOpenInvoices(invoices: ContractOpenInvoice[]): string[] {
  if (invoices.length === 0) return ['  invoices on this subscription: none'];
  return [
    '  invoices on this subscription (left as they are):',
    ...invoices.map((invoice) => {
      const due = invoice.dueDate ? `, due ${invoice.dueDate}` : '';
      const kind = invoice.status === 'draft' ? ', draft' : '';
      return `    ${invoice.id}: ${formatInvoiceAmount(invoice.amount, invoice.currency)}${due}${kind}`;
    }),
  ];
}
