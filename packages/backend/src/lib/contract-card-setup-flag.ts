import { BillingMode, SubscriptionStatus } from '@filone/shared';

/**
 * Whether get-billing may show a contract's cached card.
 *
 * This does not open the customer portal or the in-app card form. Both refuse
 * a contract account and an unmarked manual account whatever this flag says.
 * A contract customer adds a card through the Checkout setup link, which
 * checks the pending conversion on the server.
 *
 * Read per call so tests can flip it. `false` unless the value is exactly
 * `true`. sst.config.ts sets `CONTRACT_CARD_SETUP_ENABLED` to `false`.
 */
export function isContractCardSetupEnabled(): boolean {
  return process.env.CONTRACT_CARD_SETUP_ENABLED === 'true';
}

/**
 * Whether get-billing includes the contract mark and the cached card.
 *
 * The portal and the in-app setup form do not call this.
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

/**
 * The customer portal and the in-app card form never open for these rows.
 *
 * A contract account and an unmarked manual account are both `manual`.
 * `CONTRACT_CARD_SETUP_ENABLED` is not an input: turning it on does not open
 * the portal.
 */
export function isManualAccountPortalRefused(record: { subscriptionStatus?: string }): boolean {
  return record.subscriptionStatus === SubscriptionStatus.Manual;
}
