import { useQuery } from '@tanstack/react-query';
import { SubscriptionStatus, getTrialCapLimits, getUsageLimits } from '@filone/shared';
import type { Subscription } from '@filone/shared';
import { getBilling, getMe, getUsage } from '../lib/api.js';
import { queryKeys, USAGE_STALE_TIME } from '../lib/query-client.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { daysUntil, formatDateTime } from '../lib/time.js';
import { monogramFromName } from '../lib/monogram.js';

export function useSidebarData() {
  const { data: me } = useQuery({ queryKey: queryKeys.me, queryFn: () => getMe() });
  // Every banner below the nav is a billing fact, and `billing.view` is what
  // says whether the console may know them. Without it the request is not made,
  // and the banners are absent rather than guessed at.
  const mayReadBilling = useHasPermission('billing.view');
  const { data: billingData } = useQuery({
    queryKey: queryKeys.billing,
    queryFn: getBilling,
    enabled: mayReadBilling,
  });
  // Read through the permission, not just the `enabled` flag. A mounted sidebar
  // is a live observer, so a disabled query keeps serving the answer it already
  // has — the "No active plan" and "Payment failed" banners would keep offering
  // a /billing button the caller can no longer open. Same read as
  // `DashboardPage.tsx`, so every derived value goes absent at once.
  const billing = mayReadBilling ? billingData : undefined;
  const { data: usage } = useQuery({
    queryKey: queryKeys.usage,
    queryFn: getUsage,
    staleTime: USAGE_STALE_TIME,
  });

  const displayName = me?.name || me?.email || 'User';
  const {
    isTrialing,
    isPastDue,
    isActivePaid,
    isInactive,
    trialDays,
    trialEndsLabel,
    graceDays,
    graceEndsLabel,
  } = getSubscriptionFacts(billing?.subscription);
  // The trial caps are the account's overrides, or the 1 TB / 2 TB defaults.
  // They are the right denominator for a trial and a lie for anyone whose plan
  // the console cannot read: a Member on pay-as-you-go would have seen a meter
  // filling toward 1 TB. Without billing there is no limit to measure against,
  // so the meters show usage and drop the denominator. A paid plan is unlimited.
  const trialCaps = getTrialCapLimits(billing?.subscription);
  const limits = isActivePaid ? getUsageLimits(true) : trialCaps;
  const storageUsed = usage?.storage.usedBytes ?? 0;
  const egressUsed = usage?.egress.usedBytes ?? 0;
  const limitsKnown = billing !== undefined;
  const storagePct = trialUsagePercent(
    isTrialing,
    limitsKnown,
    storageUsed,
    limits.storageLimitBytes,
  );
  const egressPct = trialUsagePercent(isTrialing, limitsKnown, egressUsed, limits.egressLimitBytes);

  return {
    me,
    displayName,
    initial: monogramFromName(displayName),
    isTrialing,
    isPastDue,
    isInactive,
    trialDays,
    trialEndsLabel,
    graceDays,
    graceEndsLabel,
    storageUsed,
    storagePct,
    egressUsed,
    egressPct,
    /** Trial caps for the meters. The product defaults when the account has no override. */
    storageLimitBytes: trialCaps.storageLimitBytes,
    egressLimitBytes: trialCaps.egressLimitBytes,
    /** Whether a meter has a denominator to show. False hides the limit. */
    limitsKnown,
  };
}

/**
 * How full a trial meter is.
 *
 * A cap of zero is already met, so the meter reads full. Any other trial cap
 * is usage over that cap, clamped at full. Without a readable plan, or with a
 * cap that is not a positive allowance, there is no meter to fill.
 */
function trialUsagePercent(
  isTrialing: boolean,
  limitsKnown: boolean,
  usedBytes: number,
  capBytes: number,
): number {
  if (isTrialing && capBytes === 0) return 100;
  if (!limitsKnown || capBytes <= 0) return 0;
  return Math.min(100, (usedBytes / capBytes) * 100);
}

function getSubscriptionFacts(subscription: Subscription | undefined) {
  const status = subscription?.status;
  const trialEndsAt = subscription?.trialEndsAt;
  const gracePeriodEndsAt = subscription?.gracePeriodEndsAt;
  const isTrialing = status === SubscriptionStatus.Trialing;
  return {
    isTrialing,
    isPastDue: status === SubscriptionStatus.PastDue,
    isActivePaid: status === SubscriptionStatus.Active || status === SubscriptionStatus.Manual,
    isInactive: status === SubscriptionStatus.Inactive,
    trialDays: isTrialing && trialEndsAt ? daysUntil(trialEndsAt) : null,
    trialEndsLabel: trialEndsAt ? `Expires ${formatDateTime(trialEndsAt)}` : undefined,
    graceDays: gracePeriodEndsAt ? daysUntil(gracePeriodEndsAt) : null,
    graceEndsLabel: gracePeriodEndsAt ? `Expires ${formatDateTime(gracePeriodEndsAt)}` : undefined,
  };
}
