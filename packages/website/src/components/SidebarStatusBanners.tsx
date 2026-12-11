import { clsx } from 'clsx';

import { formatBytes } from '@filone/shared';

import { daysRemainingLabel, formatTrialDaysLeft } from '../lib/time.js';
import { Button } from './Button.js';

export type StatusBannersProps = {
  collapsed: boolean;
  isTrialing: boolean;
  trialDays: number | null;
  trialEndsLabel: string | undefined;
  storageUsed: number;
  storagePct: number;
  /** Trial storage cap in bytes. The sidebar shows this next to usage. */
  storageLimitBytes: number;
  egressUsed: number;
  egressPct: number;
  /** Trial egress cap in bytes. The sidebar shows this next to usage. */
  egressLimitBytes: number;
  /**
   * Whether the plan's allowances are known. A meter needs a denominator, and
   * the console only has one when it could read billing — the free tier's is
   * not a safe stand-in for a plan it never saw.
   */
  limitsKnown: boolean;
  graceDays: number | null;
  graceEndsLabel: string | undefined;
  isPastDue: boolean;
  isInactive: boolean;
  showTestIds: boolean;
};

export function StatusBanners({
  collapsed,
  isTrialing,
  trialDays,
  trialEndsLabel,
  storageUsed,
  storagePct,
  storageLimitBytes,
  egressUsed,
  egressPct,
  egressLimitBytes,
  limitsKnown,
  graceDays,
  graceEndsLabel,
  isPastDue,
  isInactive,
  showTestIds,
}: StatusBannersProps) {
  return (
    <>
      {!collapsed && isTrialing && limitsKnown && (
        // One line and the way out. The meters, and what reaching each cap
        // does, live on the dashboard: the sidebar is the always-visible
        // reminder, not a second copy of the figures. The dot warms as the
        // nearer cap fills, so a glance from any page still says "look".
        <div className="px-2 py-3">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-zinc-50 py-2 pr-2 pl-3">
            <p
              className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-zinc-900"
              title={capTitle({
                storageUsed,
                storageLimitBytes,
                egressUsed,
                egressLimitBytes,
                trialEndsLabel,
              })}
            >
              <span
                aria-hidden="true"
                className={clsx(
                  'size-1.5 shrink-0 rounded-full',
                  CAP_DOT[capLevel(Math.max(storagePct, egressPct))],
                )}
              />
              <span className="truncate">
                {trialDays !== null ? formatTrialDaysLeft(trialDays) : 'Trial active'}
              </span>
            </p>
            <Button
              id={showTestIds ? 'sidebar-upgrade-button' : undefined}
              variant="ghost"
              size="sm"
              href="/billing"
              className="shrink-0"
            >
              Upgrade
            </Button>
          </div>
        </div>
      )}

      {!collapsed && isInactive && (
        <div className="px-2 py-3">
          <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3">
            <p className="text-xs font-medium text-zinc-900">No active plan</p>
            <p className="mt-1 text-xs text-zinc-500">Choose a plan to start storing data.</p>
            <div className="mt-3">
              <Button
                id={showTestIds ? 'sidebar-choose-plan-button' : undefined}
                variant="primary"
                size="sm"
                href="/billing"
                className="w-full justify-center"
              >
                Choose a plan
              </Button>
            </div>
          </div>
        </div>
      )}

      {!collapsed && isPastDue && (
        <div className="border-t border-amber-200 bg-amber-50 px-3 py-4">
          <p className="text-xs font-medium text-amber-800" title={graceEndsLabel}>
            Payment failed. Update your payment method to avoid losing access.
            {graceDays !== null ? ` ${daysRemainingLabel(graceDays)}.` : ''}
          </p>
          <div className="mt-3">
            <Button
              id={showTestIds ? 'sidebar-update-payment-button' : undefined}
              variant="primary"
              href="/billing"
              className="w-full justify-center text-xs"
            >
              Update payment
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

type CapLevel = 'ok' | 'warning' | 'critical';

/** The same thresholds the dashboard's attention list uses: 80% and 95%. */
function capLevel(percent: number): CapLevel {
  if (percent >= 95) return 'critical';
  if (percent >= 80) return 'warning';
  return 'ok';
}

const CAP_DOT: Record<CapLevel, string> = {
  ok: 'bg-brand-600',
  warning: 'bg-amber-500',
  critical: 'bg-red-600',
};

/** The figures the card no longer draws, on hover, for anyone who wants them here. */
function capTitle({
  storageUsed,
  storageLimitBytes,
  egressUsed,
  egressLimitBytes,
  trialEndsLabel,
}: {
  storageUsed: number;
  storageLimitBytes: number;
  egressUsed: number;
  egressLimitBytes: number;
  trialEndsLabel: string | undefined;
}): string {
  return [
    trialEndsLabel,
    `Storage ${formatBytes(storageUsed)} of ${formatBytes(storageLimitBytes)}`,
    `Egress ${formatBytes(egressUsed)} of ${formatBytes(egressLimitBytes)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
