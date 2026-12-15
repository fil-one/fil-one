#!/usr/bin/env node

// Creates the contract prices the conversion reuses. The conversion function
// does not create prices or products (decision 30). Run this in Stripe test
// mode before a sandbox rehearsal. Live creation is a separate step and needs
// Dom's OK: this script refuses any key that is not sk_test_ or rk_test_.
//
// Usage:
//   STRIPE_SECRET_KEY=sk_test_... pnpm exec tsx bin/ensure-contract-prices.ts --currency usd --amount-cents 120000 --cadence month --cap-tb 10 --rate-cents 0 --meter-id mtr_test
//
// The script prints the lookup keys and creates a missing price. It does not
// print the key.

import Stripe from 'stripe';

import {
  assertStripeTestModeKey,
  foundPriceProblem,
  includedUnits,
  overageUnitAmount,
  type ContractPriceSpec,
  type ReusablePrice,
} from '@filone/backend/src/lib/contract-conversion-prices.ts';

const key = process.env.STRIPE_SECRET_KEY ?? '';
assertStripeTestModeKey(key);

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const name = argv[i];
  const value = argv[i + 1];
  if (name?.startsWith('--') && value) args.set(name.slice(2), value);
}

const currency = args.get('currency') ?? 'usd';
const amount = args.get('amount-cents') ?? '120000';
const cadence = args.get('cadence') ?? 'month';
const cap = args.get('cap-tb') ?? '10';
const rate = args.get('rate-cents') ?? '0';
const meterId = args.get('meter-id');
if (!meterId) throw new Error('Pass --meter-id, the stage usage meter.');

const feeKey = `filone_contract_fee_${currency}_${cadence}_${amount}`;
const overageKey = `filone_contract_overage_${currency}_${meterId}_${rate}_${cap.replaceAll('.', 'p')}`;
const stripe = new Stripe(key);
const fee = await ensure(stripe, feeKey, {
  currency,
  unit_amount: Number(amount),
  recurring: { interval: cadence === 'year' ? 'year' : 'month', usage_type: 'licensed' },
  product_data: { name: 'Fil One contract fee' },
});
const flatOverage: Stripe.PriceCreateParams = {
  currency,
  unit_amount: 0,
  recurring: { interval: 'month', usage_type: 'metered', meter: meterId },
  product_data: { name: 'Fil One contract overage' },
};
const tieredOverage: Stripe.PriceCreateParams = {
  currency,
  billing_scheme: 'tiered',
  tiers_mode: 'graduated',
  recurring: { interval: 'month', usage_type: 'metered', meter: meterId },
  product_data: { name: 'Fil One contract overage' },
  tiers: [
    { up_to: includedUnits(cap), unit_amount: 0 },
    // Stripe brands a decimal string. The helper already returns that string.
    { up_to: 'inf', unit_amount_decimal: overageUnitAmount(rate) as unknown as Stripe.Decimal },
  ],
};
const overage = await ensure(stripe, overageKey, rate === '0' ? flatOverage : tieredOverage);
console.log(JSON.stringify({ feePriceId: fee, overagePriceId: overage, feeKey, overageKey }));

async function ensure(
  client: Stripe,
  lookupKey: string,
  params: Stripe.PriceCreateParams,
): Promise<string> {
  const listed = await client.prices.list({
    lookup_keys: [lookupKey],
    limit: 1,
    expand: ['data.tiers'],
  });
  const found = listed.data.find((price) => price.active && price.lookup_key === lookupKey);
  if (found) {
    const problem = foundPriceProblem(asReusable(found), specOf(params));
    if (problem) {
      throw new Error(`Existing price ${found.id} for ${lookupKey} was not reused: ${problem}`);
    }
    return found.id;
  }
  const created = await client.prices.create({ ...params, lookup_key: lookupKey });
  if (created.livemode !== false) {
    throw new Error(`Created price ${created.id} for ${lookupKey} is not test mode.`);
  }
  return created.id;
}

function specOf(params: Stripe.PriceCreateParams): ContractPriceSpec {
  const recurring = params.recurring;
  return {
    currency: params.currency ?? 'usd',
    unitAmount: typeof params.unit_amount === 'number' ? params.unit_amount : null,
    interval: recurring?.interval ?? 'month',
    usageType: recurring?.usage_type === 'metered' ? 'metered' : 'licensed',
    ...(typeof recurring?.meter === 'string' ? { meterId: recurring.meter } : {}),
    ...(params.tiers
      ? {
          tiers: params.tiers.map((tier) => ({
            upTo: tier.up_to === 'inf' ? null : (tier.up_to ?? null),
            unitAmount: typeof tier.unit_amount === 'number' ? tier.unit_amount : null,
            unitAmountDecimal:
              tier.unit_amount_decimal == null ? null : String(tier.unit_amount_decimal),
            flatAmount: typeof tier.flat_amount === 'number' ? tier.flat_amount : 0,
          })),
        }
      : {}),
  };
}

function asReusable(price: Stripe.Price): ReusablePrice {
  return {
    id: price.id,
    livemode: price.livemode,
    currency: price.currency,
    unit_amount: price.unit_amount,
    billing_scheme: price.billing_scheme,
    tiers_mode: price.tiers_mode,
    tiers: price.tiers?.map((tier) => ({
      up_to: tier.up_to,
      unit_amount: tier.unit_amount,
      unit_amount_decimal:
        tier.unit_amount_decimal == null ? null : String(tier.unit_amount_decimal),
      flat_amount: tier.flat_amount,
      flat_amount_decimal:
        tier.flat_amount_decimal == null ? null : String(tier.flat_amount_decimal),
    })),
    recurring: price.recurring
      ? {
          interval: price.recurring.interval,
          interval_count: price.recurring.interval_count ?? 1,
          usage_type: price.recurring.usage_type,
          meter: typeof price.recurring.meter === 'string' ? price.recurring.meter : null,
        }
      : null,
  };
}
