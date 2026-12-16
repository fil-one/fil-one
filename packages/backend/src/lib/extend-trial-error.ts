/**
 * Why a change was refused. One code per rule, so a caller can branch on it
 * and a test can name the rule that fired.
 */
export const TRIAL_CHANGE_REFUSALS = [
  'reason_required',
  'reason_too_long',
  'actor_required',
  'request_required',
  'account_required',
  'trial_end_conflict',
  'no_change',
  'invalid_trial_end',
  'invalid_extend_days',
  'extension_too_long',
  'would_shorten',
  'not_trialing',
  'canceled',
  'cancel_scheduled',
  'manual_billing',
  'deleting',
  'missing_billing_row',
  'missing_profile',
  'missing_subscription',
  'missing_trial_end',
  'stripe_not_trialing',
  'stripe_mismatch',
  'cap_out_of_bounds',
  'lock_lost',
  'invalid_input',
] as const;

export type TrialChangeRefusal = (typeof TRIAL_CHANGE_REFUSALS)[number];

export class TrialChangeRefused extends Error {
  readonly code: TrialChangeRefusal;

  constructor(code: TrialChangeRefusal, message: string) {
    super(message);
    this.name = 'TrialChangeRefused';
    this.code = code;
  }
}

export const TRIAL_CHANGE_LOCK_LOST =
  'The account changed while the trial was being updated. Stripe may already show the new trial end; retrying is safe.';

export function refuse(code: TrialChangeRefusal, message: string): never {
  throw new TrialChangeRefused(code, message);
}
