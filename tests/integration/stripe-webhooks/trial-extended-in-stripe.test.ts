import { describe, it, beforeEach, afterEach, expect } from 'vitest';
import {
  createTestCustomer,
  seedBillingRecord,
  deleteBillingRecord,
  getStripeClient,
  getBillingRecord,
  getStripePriceId,
  pollUntil,
  testOrgId,
} from './helpers.js';

const DAY_S = 24 * 60 * 60;

/** Our trial end for a Stripe trial_end: Stripe's runs on through the 7-day grace. */
const getProductTrialEnd = (stripeTrialEnd: number) =>
  new Date((stripeTrialEnd - 7 * DAY_S) * 1000).toISOString();

async function pollForTrialEndsAt(userId: string, expected: string) {
  return pollUntil(async () => {
    const row = await getBillingRecord(userId);
    return row?.trialEndsAt?.S === expected ? row : null;
  }, 60_000);
}

// Ops extends trials in the Stripe dashboard; the row must follow, or the
// console and the grace-period enforcer lock the org on the old date (sc-1855).
describe('Trial extended in Stripe (customer.subscription.updated)', () => {
  let userId: string;
  let cusId: string;
  let subId: string;
  let stripeTrialEnd: number;

  beforeEach(async () => {
    userId = `test-tes-${crypto.randomUUID()}`;
    cusId = await createTestCustomer(userId);
    await seedBillingRecord(userId, cusId, 'trialing');
    stripeTrialEnd = Math.floor(Date.now() / 1000) + 37 * DAY_S;
    const sub = await getStripeClient().subscriptions.create({
      customer: cusId,
      items: [{ price: getStripePriceId() }],
      trial_end: stripeTrialEnd,
      metadata: { userId, orgId: testOrgId(userId) },
    });
    subId = sub.id;
    await pollForTrialEndsAt(userId, getProductTrialEnd(stripeTrialEnd));
  }, 120_000);

  afterEach(async () => {
    await getStripeClient().customers.del(cusId);
    await deleteBillingRecord(userId);
  });

  it('moves the trial end when the trial is extended in Stripe', async () => {
    const extended = stripeTrialEnd + 30 * DAY_S;
    await getStripeClient().subscriptions.update(subId, {
      trial_end: extended,
      proration_behavior: 'none',
    });

    const row = await pollForTrialEndsAt(userId, getProductTrialEnd(extended));
    expect(row).toMatchObject({
      subscriptionStatus: { S: 'trialing' },
      trialEndsAt: { S: getProductTrialEnd(extended) },
    });
  });

  it('puts an org in the grace period its expired trial started back on its trial when the trial is extended in Stripe', async () => {
    const pastTrialEnd = Date.now() - 2 * DAY_S * 1000;
    await seedBillingRecord(userId, cusId, 'grace_period', {
      subscriptionId: { S: subId },
      trialEndsAt: { S: new Date(pastTrialEnd).toISOString() },
      gracePeriodEndsAt: { S: new Date(pastTrialEnd + 7 * DAY_S * 1000).toISOString() },
    });

    const extended = stripeTrialEnd + 30 * DAY_S;
    await getStripeClient().subscriptions.update(subId, {
      trial_end: extended,
      proration_behavior: 'none',
    });

    const row = await pollForTrialEndsAt(userId, getProductTrialEnd(extended));
    expect(row).toMatchObject({
      subscriptionStatus: { S: 'trialing' },
      trialEndsAt: { S: getProductTrialEnd(extended) },
    });
    expect(row).not.toHaveProperty('gracePeriodEndsAt');
  });
});
