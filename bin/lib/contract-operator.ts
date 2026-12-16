// What the operator confirms before a contract conversion writes.
//
// A dry run and `--execute` are separate processes. The execute process reads
// the row again, so a check that only compares two reads inside that process
// would accept a row another operator converted after the dry run. The
// fingerprint is the dry run's verified snapshot. Execute refuses unless the
// operator passes that fingerprint and the fresh check still hashes to it.

import { createHash } from 'node:crypto';

import { BillingMode } from '@filone/shared';

/** Execute was asked to write without the fingerprint the dry run printed. */
export const CONTRACT_FINGERPRINT_REQUIRED =
  'Pass --confirmed with the fingerprint the dry run printed. Run the dry run again.';

/** The fresh check is not the snapshot the dry run printed. */
export const CONTRACT_FINGERPRINT_MISMATCH =
  'The billing row changed since the dry run. Run the dry run again and pass --confirmed with the fingerprint it prints.';

/**
 * The snapshot a dry run verified.
 *
 * Optional strings are the exact stored attributes. Absent is not the same as
 * a blank string: the fingerprint keeps both, so a trimmed copy cannot match
 * a row the operator did not see.
 */
export interface ContractConversionFingerprintFields {
  stage: string;
  orgId: string;
  /** The subscription id the check accepted. The write would store this id. */
  subscriptionId: string;
  /** Exact `stripeCustomerId` attribute. */
  storedStripeCustomerId: string;
  /** Stripe's status at the check. */
  stripeStatus: string;
  /** Exact `subscriptionStatus` attribute. Absent when the row had none. */
  subscriptionStatus?: string;
  /** Exact `subscriptionId` attribute. Absent when the row had none. */
  seenSubscriptionId?: string;
  /** Exact `billingMode` attribute. Absent when the row had none. */
  billingMode?: string;
}

/**
 * A sha256 of the verified snapshot.
 *
 * The object keys are alphabetical and every stored field is present (`null`
 * when the attribute was absent). That order is the fingerprint: reordering
 * the keys would make an old dry run stop matching.
 */
export function fingerprintContractConversion(fields: ContractConversionFingerprintFields): string {
  const canonical = {
    billingMode: fields.billingMode ?? null,
    orgId: fields.orgId,
    seenSubscriptionId: fields.seenSubscriptionId ?? null,
    stage: fields.stage,
    storedStripeCustomerId: fields.storedStripeCustomerId,
    stripeStatus: fields.stripeStatus,
    subscriptionId: fields.subscriptionId,
    subscriptionStatus: fields.subscriptionStatus ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Why a row that is already a contract on another subscription cannot be
 * overwritten, or undefined when the write may proceed.
 *
 * The same subscription does not need `--replace-subscription`. A different
 * one does, and the flag has to be that stored id. A flag that names some
 * other id is a refusal even when the row is not a contract yet, so a typo
 * is not ignored.
 */
export function findContractReplacementRefusal(
  verified: {
    billingMode?: string;
    seenSubscriptionId?: string;
    subscriptionId: string;
  },
  replaceSubscriptionId: string | undefined,
): string | undefined {
  const current = verified.seenSubscriptionId;
  const replacing = replaceSubscriptionId?.trim() ?? '';
  if (replacing && replacing !== current) {
    return (
      `--replace-subscription is ${replacing}, and the billing row's subscription is ` +
      `${current ?? '(none)'}. Run the dry run again.`
    );
  }
  if (verified.billingMode !== BillingMode.Contract || current === verified.subscriptionId) {
    return undefined;
  }
  if (replacing === current && current) return undefined;
  if (!current) {
    return 'The row is already a contract and has no subscription id. Run the dry run again.';
  }
  return `The row is already a contract on ${current}. Pass --replace-subscription ${current}, then run the dry run again.`;
}

/** Old and new subscription id, status, and billing mode. No DynamoDB expression. */
export function describeContractChange(verified: {
  seenSubscriptionId?: string;
  subscriptionId: string;
  subscriptionStatus?: string;
  billingMode?: string;
  stripeStatus: string;
  stripeCustomerId: string;
}): string[] {
  return [
    `  subscription: ${verified.seenSubscriptionId ?? '(none)'} -> ${verified.subscriptionId}`,
    `  status: ${verified.subscriptionStatus ?? '(none)'} -> manual`,
    `  billing mode: ${verified.billingMode ?? '(none)'} -> contract`,
    `  stripe status: ${verified.stripeStatus}`,
    `  customer: ${verified.stripeCustomerId}`,
  ];
}
