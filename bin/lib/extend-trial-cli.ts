// Flag mapping and the printed diff for ../extend-trial.ts. The change itself
// is extendTrial in the backend.

export interface ExtendTrialCliInput {
  orgId?: string;
  reason?: string;
  days?: string;
  trialEnd?: string;
  actor?: string;
  actorEmail?: string;
  execute: boolean;
}

export interface ExtendTrialCliRequest {
  accountId: string;
  reason: string;
  actor: { id: string; email?: string };
  dryRun: boolean;
  extendDays?: number;
  newTrialEnd?: string;
}

export type ExtendTrialCliResult =
  | { ok: true; request: ExtendTrialCliRequest }
  | { ok: false; refusal: string };

export function buildExtendTrialRequest(input: ExtendTrialCliInput): ExtendTrialCliResult {
  const accountId = input.orgId?.trim() ?? '';
  const reason = input.reason?.trim() ?? '';
  const actorId = input.actor?.trim() ?? '';
  if (!accountId) return { ok: false, refusal: 'An account id is required.' };
  if (!reason) return { ok: false, refusal: 'A reason is required.' };
  if (!actorId) return { ok: false, refusal: 'An actor id is required.' };
  const length = trialLength(input.days, input.trialEnd);
  if (!length.ok) return length;
  const email = input.actorEmail?.trim();
  return {
    ok: true,
    request: {
      accountId,
      reason,
      actor: email ? { id: actorId, email } : { id: actorId },
      dryRun: !input.execute,
      ...length.value,
    },
  };
}

function trialLength(
  days: string | undefined,
  trialEnd: string | undefined,
):
  | { ok: true; value: { extendDays: number } | { newTrialEnd: string } }
  | { ok: false; refusal: string } {
  if (days !== undefined && trialEnd !== undefined) {
    return { ok: false, refusal: 'Pass --days or --trial-end, not both.' };
  }
  if (days !== undefined) {
    if (!/^[1-9]\d*$/.test(days)) {
      return { ok: false, refusal: '--days must be a positive whole number.' };
    }
    return { ok: true, value: { extendDays: Number(days) } };
  }
  if (trialEnd !== undefined) {
    // Same rule as extendTrial: a zone is required. Date.parse accepts a bare date.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trialEnd)) {
      return {
        ok: false,
        refusal: '--trial-end must be an ISO-8601 timestamp with a time zone.',
      };
    }
    return { ok: true, value: { newTrialEnd: trialEnd } };
  }
  return { ok: false, refusal: 'Pass --days or --trial-end.' };
}

export interface TrialChangeReport {
  stage: string;
  accountId: string;
  reason: string;
  execute: boolean;
  result: {
    applied: boolean;
    before: TrialChangeDates;
    after: TrialChangeDates;
  };
}

interface TrialChangeDates {
  subscriptionStatus: string;
  trialEndsAt: string;
  stripeTrialEnd: string;
  trialStorageLimitBytes?: number;
  trialEgressLimitBytes?: number;
}

/** The before/after an operator reads. It never includes a secret. */
export function formatTrialChangeReport(report: TrialChangeReport): string {
  const mode = report.execute ? 'EXECUTE' : 'DRY-RUN';
  return [
    `${mode} — extend trial`,
    `  stage:   ${report.stage}`,
    `  org:     ${report.accountId}`,
    `  reason:  ${report.reason}`,
    `  applied: ${report.result.applied}`,
    '',
    'Before:',
    formatSnapshot(report.result.before),
    '',
    'After:',
    formatSnapshot(report.result.after),
    '',
    'Stripe trial_end is the user-facing trial end plus 7 days of grace, with no proration.',
  ].join('\n');
}

function formatSnapshot(snapshot: TrialChangeDates): string {
  const caps = [
    snapshot.trialStorageLimitBytes === undefined
      ? undefined
      : `  trialStorageLimitBytes: ${snapshot.trialStorageLimitBytes}`,
    snapshot.trialEgressLimitBytes === undefined
      ? undefined
      : `  trialEgressLimitBytes:  ${snapshot.trialEgressLimitBytes}`,
  ].filter((line): line is string => line !== undefined);
  return [
    `  subscriptionStatus: ${snapshot.subscriptionStatus}`,
    `  trialEndsAt:        ${snapshot.trialEndsAt}`,
    `  stripeTrialEnd:     ${snapshot.stripeTrialEnd}`,
    ...caps,
  ].join('\n');
}
