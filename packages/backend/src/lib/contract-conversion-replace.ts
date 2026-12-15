// Whether a contract row may be pointed at a different subscription.
//
// The operator script and the conversion apply step both ask this. Apply
// passes the subscription id stored on the server-side preview, not a value
// the client sent with the apply call. The exact stored id stays in the
// fingerprint and in the DynamoDB condition; this check does not trim it.

import { BillingMode } from '@filone/shared';

import { isContractSubscriptionId } from './contract-conversion.ts';

/**
 * Why a row that is already a contract on another subscription cannot be
 * overwritten, or undefined when the write may proceed.
 *
 * The same subscription does not need a replacement id. A different one does,
 * and that id has to be the exact stored value. A missing, blank, or padded
 * stored id cannot be named by the flag: the flag is trimmed, and the stored
 * value is compared exactly, so those rows stay unchanged and need a person
 * to repair them.
 */
export function findContractReplacementRefusal(
  verified: {
    billingMode?: string;
    seenSubscriptionId?: string;
    subscriptionId: string;
  },
  replaceSubscriptionId: string | undefined,
): string | undefined {
  const repair = storedSubscriptionRepair(verified);
  if (repair) return repair;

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
  return `The row is already a contract on ${current}. Pass --replace-subscription ${current}, then run the dry run again.`;
}

/**
 * A contract row whose stored subscription id cannot be passed as a flag.
 *
 * Absent, blank, and padded values all fail closed. The message says to
 * repair the row by hand because running the dry run again cannot mint an id
 * the flag is able to spell.
 */
function storedSubscriptionRepair(verified: {
  billingMode?: string;
  seenSubscriptionId?: string;
  subscriptionId: string;
}): string | undefined {
  if (verified.billingMode !== BillingMode.Contract) return undefined;
  if (verified.seenSubscriptionId === verified.subscriptionId) return undefined;
  const current = verified.seenSubscriptionId;
  if (current !== undefined && isContractSubscriptionId(current)) return undefined;
  if (current === undefined) {
    return (
      'The row is already a contract and has no subscription id. Repair the billing row by hand. ' +
      'No --replace-subscription value can name a missing id.'
    );
  }
  return (
    `The row is already a contract and its stored subscription id is ${JSON.stringify(current)}, ` +
    'which is not a subscription id --replace-subscription can pass. Repair the billing row by hand. ' +
    'The stored value is left unchanged.'
  );
}
