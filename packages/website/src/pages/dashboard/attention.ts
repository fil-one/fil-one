import { SubscriptionStatus, formatBytes, type AccessKey, type BillingInfo } from '@filone/shared';

import { daysUntil, pluralizeDays } from '../../lib/time.js';

/**
 * How loud an item is. The list sorts on it, so the order of the members here
 * is the order on the page: the first one is the one the reader sees first.
 */
export type AttentionSeverity = 'critical' | 'warning' | 'housekeeping';

const SEVERITY_ORDER: Record<AttentionSeverity, number> = {
  critical: 0,
  warning: 1,
  housekeeping: 2,
};

export interface AttentionItem {
  /** Stable, for React keys and tests. */
  id: string;
  severity: AttentionSeverity;
  title: string;
  /** What happens if nobody acts, or who can. Optional on housekeeping rows. */
  detail?: string;
  action?: { label: string; href: string };
}

/** The strip never grows past this many rows, so it cannot push the page down. */
export const MAX_ATTENTION_ITEMS = 3;

/** A trial cap at or past this share of its allowance earns a row. */
export const CAP_WARNING_RATIO = 0.8;
/** Past this share, the row turns critical. */
export const CAP_CRITICAL_RATIO = 0.95;
/** A trial this close to its end earns a row even with usage well under the caps. */
export const TRIAL_ENDING_DAYS = 3;
/** A key expiring within this many days is worth a housekeeping row. */
export const KEY_EXPIRY_DAYS = 7;

export interface AttentionInput {
  /** Absent for a role without `billing.view`: billing facts are not theirs to see. */
  billing?: BillingInfo;
  /** Whether the caller can fix a billing problem, rather than only read it. */
  mayManageBilling: boolean;
  storageUsedBytes: number;
  /**
   * Egress the usage endpoint reports. It is a rolling 30-day total, while the
   * trial cap is one budget across the whole trial: for a 30-day trial they are
   * the same window, so this is the best figure available until the endpoint
   * reports trial-to-date egress.
   */
  egressUsedBytes: number;
  trialStorageLimitBytes: number;
  trialEgressLimitBytes: number;
  /** The keys the caller can see. The server already scopes these to their own for a Member. */
  keys?: readonly AccessKey[];
  /** Injected so tests do not depend on the clock. */
  now?: Date;
}

/**
 * Everything on the account that needs a person, most urgent first, capped at
 * {@link MAX_ATTENTION_ITEMS}.
 *
 * Tenant locks (write-locked, disabled) are deliberately absent: the app shell
 * already shows them above every page, and saying it twice on the dashboard
 * would break "one home per fact".
 */
export function getAttentionItems(input: AttentionInput): AttentionItem[] {
  const items = [
    ...getBillingItems(input),
    ...getTrialCapItems(input),
    ...getHousekeepingItems(input),
  ];
  // `sort` is stable, so items of one severity keep the order they were built in.
  return items
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_ATTENTION_ITEMS);
}

function billingAction(mayManageBilling: boolean, label: string): AttentionItem['action'] {
  return mayManageBilling ? { label, href: '/billing' } : undefined;
}

function getBillingItems(input: AttentionInput): AttentionItem[] {
  const status = input.billing?.subscription.status;
  if (status === SubscriptionStatus.PastDue) return [getPaymentFailedItem(input.mayManageBilling)];
  if (status === SubscriptionStatus.Trialing) return getTrialEndingItems(input);
  return [];
}

function getPaymentFailedItem(mayManageBilling: boolean): AttentionItem {
  return {
    id: 'payment-failed',
    severity: 'critical',
    title: 'Payment failed. Uploads are paused until it is paid.',
    detail: mayManageBilling
      ? 'Update your payment method to resume uploads.'
      : 'Ask an organization owner to update the payment method.',
    action: billingAction(mayManageBilling, 'Update payment'),
  };
}

function getTrialEndingItems({
  billing,
  mayManageBilling,
  now = new Date(),
}: AttentionInput): AttentionItem[] {
  const trialEndsAt = billing?.subscription.trialEndsAt;
  if (!trialEndsAt) return [];
  const days = daysUntil(trialEndsAt, now);
  if (days > TRIAL_ENDING_DAYS) return [];
  return [
    {
      id: 'trial-ending',
      severity: days <= 1 ? 'critical' : 'warning',
      title: days === 0 ? 'Your trial ends today.' : `Your trial ends in ${pluralizeDays(days)}.`,
      detail: mayManageBilling
        ? 'Add a payment method to keep access to your data.'
        : 'Ask an organization owner to add a payment method.',
      action: billingAction(mayManageBilling, 'Add payment method'),
    },
  ];
}

function capSeverity(ratio: number): AttentionSeverity | null {
  if (ratio >= CAP_CRITICAL_RATIO) return 'critical';
  if (ratio >= CAP_WARNING_RATIO) return 'warning';
  return null;
}

/**
 * The two trial caps behave differently (docs: billing/trial), so each row says
 * what reaching its cap does. Egress is the dangerous one: it disables the
 * account outright, with no read-only period first.
 */
function getTrialCapItems(input: AttentionInput): AttentionItem[] {
  if (input.billing?.subscription.status !== SubscriptionStatus.Trialing) return [];
  const items: AttentionItem[] = [];

  const caps = [
    {
      id: 'trial-egress-cap',
      used: input.egressUsedBytes,
      limit: input.trialEgressLimitBytes,
      noun: 'Egress',
      consequence: (limit: string) => `Your account will be disabled at ${limit}.`,
    },
    {
      id: 'trial-storage-cap',
      used: input.storageUsedBytes,
      limit: input.trialStorageLimitBytes,
      noun: 'Storage',
      consequence: (limit: string) => `Uploads stop at ${limit}.`,
    },
  ];

  for (const cap of caps) {
    // A cap of zero is a real setting, not a missing one: it is already reached
    const severity = capSeverity(cap.limit > 0 ? cap.used / cap.limit : 1);
    if (!severity) continue;
    items.push({
      id: cap.id,
      severity,
      title: `${cap.noun} is at ${formatBytes(cap.used)} of ${formatBytes(cap.limit)}.`,
      detail: `${cap.consequence(formatBytes(cap.limit))} ${
        input.mayManageBilling
          ? 'Add a payment method to keep going.'
          : 'Ask an organization owner to add a payment method.'
      }`,
      action: billingAction(input.mayManageBilling, 'Add payment method'),
    });
  }
  return items;
}

function getHousekeepingItems({ keys, now = new Date() }: AttentionInput): AttentionItem[] {
  if (!keys) return [];
  const horizon = now.getTime() + KEY_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  const expiring = keys.filter((key) => {
    if (key.status !== 'active' || !key.expiresAt) return false;
    const expiresAt = new Date(key.expiresAt).getTime();
    return expiresAt >= now.getTime() && expiresAt <= horizon;
  });
  if (expiring.length === 0) return [];

  // One row for all of them: housekeeping must never take more than one of the
  // strip's slots, or it could push a billing problem off the page.
  return [
    {
      id: 'keys-expiring',
      severity: 'housekeeping',
      title:
        expiring.length === 1
          ? `API key ${expiring[0].keyName} expires this week.`
          : `${expiring.length} API keys expire this week.`,
      action: { label: 'Review keys', href: '/api-keys' },
    },
  ];
}
