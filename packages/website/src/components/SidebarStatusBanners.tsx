import { clsx } from 'clsx';

import { formatBytes } from '@filone/shared';

import { daysRemainingLabel, formatTrialDaysLeft } from '../lib/time.js';
import { CAP_CRITICAL_RATIO, CAP_WARNING_RATIO } from '../pages/dashboard/attention.js';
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
  const capNote = nearestCapNote({ storagePct, egressPct });

  return (
    <>
      {!collapsed && isTrialing && limitsKnown && (
        // The days left and the way out. The meters, and what reaching each cap
        // does, live on the dashboard: the sidebar is the always-visible
        // reminder, not a second copy of the figures. The dot warms as the
        // nearer cap fills, so a glance from any page still says "look".
        <div className="px-2 py-3">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface-subtle py-2 pr-2 pl-3">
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
              <span className="flex min-w-0 flex-col">
                <span className="truncate">
                  {trialDays !== null ? formatTrialDaysLeft(trialDays) : 'Trial active'}
                </span>
                {/* The dot's colour is not the only sign: the fuller cap is named
                    too, on its own line because the sidebar cuts off a longer one. */}
                {capNote && <span className="truncate text-zinc-500">{capNote}</span>}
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
          <div className="rounded-lg border border-line bg-surface-subtle p-3">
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
        <div className="border-t border-warning-border bg-warning-surface px-3 py-4">
          <p className="text-xs font-medium text-warning-foreground" title={graceEndsLabel}>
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

/** The same thresholds the dashboard's attention list uses. */
function capLevel(percent: number): CapLevel {
  if (percent >= CAP_CRITICAL_RATIO * 100) return 'critical';
  if (percent >= CAP_WARNING_RATIO * 100) return 'warning';
  return 'ok';
}

/** "Egress 82%" for the fuller cap once it reaches a warning, otherwise nothing. */
function nearestCapNote({
  storagePct,
  egressPct,
}: {
  storagePct: number;
  egressPct: number;
}): string | null {
  const [noun, percent] = egressPct >= storagePct ? ['Egress', egressPct] : ['Storage', storagePct];
  if (capLevel(percent) === 'ok') return null;
  return `${noun} ${Math.round(percent)}%`;
}

const CAP_DOT: Record<CapLevel, string> = {
  ok: 'bg-brand-600',
  warning: 'bg-warning-dot',
  critical: 'bg-error-dot',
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
