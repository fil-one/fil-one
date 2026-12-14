import { BillingMode, SubscriptionStatus } from '@filone/shared';

/**
 * Contract accounts may add or update a card. Off until the Stripe customer
 * portal for a contract can update the payment method without letting the
 * customer cancel the subscription. The portal for `send_invoice` allows
 * cancel and not only edit, and the PRD leaves that configuration open.
 *
 * Read per call so tests can flip it. `false` unless the value is exactly
 * `true`. sst.config.ts sets `CONTRACT_CARD_SETUP_ENABLED` to `false`.
 *
 * TODO(sc-1808): do not turn this on until that portal configuration exists.
 */
export function isContractCardSetupEnabled(): boolean {
  return process.env.CONTRACT_CARD_SETUP_ENABLED === 'true';
}

/**
 * Whether this billing row may open card setup or the billing portal.
 *
 * An unmarked manual row never may. A contract row may only while the flag
 * is on. Any other status is not this function's question.
 */
export function canSetupContractCard(record: {
  subscriptionStatus?: string;
  billingMode?: string;
}): boolean {
  return (
    record.subscriptionStatus === SubscriptionStatus.Manual &&
    record.billingMode === BillingMode.Contract &&
    isContractCardSetupEnabled()
  );
}
