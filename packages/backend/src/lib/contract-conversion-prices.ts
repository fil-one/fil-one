// Reuse a contract price that was created ahead of time.
//
// Decision 30 keeps the conversion key from writing prices or products. A
// missing price is a refusal, not a create. The lookup key is the whole spec,
// including the meter, so a different amount, cadence, cap, rate, or meter
// cannot reuse the wrong price. The self-serve price is never a match.
// `bin/ensure-contract-prices.ts` creates these prices in Stripe test mode.
// Live creation is a separate step and needs Dom's OK.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { collectStripePages } from './contract-conversion-pages.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface ReusablePrice {
  id: string;
  active?: boolean;
  lookup_key?: string | null;
  currency?: string;
  unit_amount?: number | null;
  unit_amount_decimal?: string | null;
  billing_scheme?: string | null;
  tiers_mode?: string | null;
  tiers?: {
    up_to: number | null;
    unit_amount?: number | null;
    unit_amount_decimal?: string | null;
  }[];
  recurring?: {
    interval?: string;
    usage_type?: string;
    meter?: string | null;
  } | null;
}

/** A Stripe test-mode key. Live keys are refused before any price is created. */
export function assertStripeTestModeKey(key: string): void {
  const usable = key.startsWith('sk_test_') || key.startsWith('rk_test_');
  if (!usable) {
    throw new Error(
      "Refusing to create prices: the key is not a Stripe test-mode key. Live price creation is a separate step and needs Dom's OK.",
    );
  }
}

export async function ensureContractPrices(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{ feePriceId: string; overagePriceId: string }> {
  const meterId = await activeMeterId(deps);
  const feePriceId = await reusePrice(deps, record.material.prices.feeLookupKey, (price) =>
    feePriceMatches(price, record),
  );
  const overagePriceId = await reusePrice(deps, record.material.prices.overageLookupKey, (price) =>
    overagePriceMatches(price, record, meterId),
  );
  return { feePriceId, overagePriceId };
}

export async function activeMeterId(deps: ContractConversionDeps): Promise<string> {
  const listed = await collectStripePages((startingAfter) =>
    deps.stripe.billing.meters.list({
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
  const meter = listed.find(
    (item) => item.event_name === deps.meterEventName && item.status === 'active',
  );
  if (!meter) refuseConversion('meter_missing', 'The stage usage meter was not found.');
  return meter.id;
}

async function reusePrice(
  deps: ContractConversionDeps,
  lookupKey: string,
  matches: (price: ReusablePrice) => boolean,
): Promise<string> {
  const listed = await collectStripePages((startingAfter) =>
    deps.stripe.prices.list({
      lookup_keys: [lookupKey],
      limit: 100,
      expand: ['data.tiers'],
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    }),
  );
  const found = listed.find(
    (price) => price.active !== false && price.lookup_key === lookupKey && matches(price),
  );
  if (!found) {
    refuseConversion(
      'price_missing',
      `No pre-created price matches ${lookupKey}. The conversion does not create prices.`,
    );
  }
  if (deps.selfServePriceId && found.id === deps.selfServePriceId) {
    refuseConversion('self_serve_price', 'The self-serve price cannot be reused for a contract.');
  }
  return found.id;
}

export function feePriceMatches(price: ReusablePrice, record: ConversionRecord): boolean {
  const terms = record.material.terms;
  const interval = terms.billingCadence === 'annual' ? 'year' : 'month';
  return (
    price.currency === terms.currency &&
    price.unit_amount === Number(terms.amountCents) &&
    price.recurring?.interval === interval &&
    price.recurring?.usage_type === 'licensed'
  );
}

export function overagePriceMatches(
  price: ReusablePrice,
  record: ConversionRecord,
  meterId: string,
): boolean {
  const rate = record.material.charges.overageCentsPerTbMonth;
  const recurring = price.recurring;
  if (recurring?.interval !== 'month' || recurring.usage_type !== 'metered') return false;
  if (recurring.meter !== meterId) return false;
  if (price.currency !== record.material.terms.currency) return false;
  if (rate === '0') return price.unit_amount === 0;
  const included = price.tiers?.[0];
  const over = price.tiers?.[1];
  return (
    price.billing_scheme === 'tiered' &&
    price.tiers_mode === 'graduated' &&
    included?.up_to === includedUnits(record.material.extras.capTb) &&
    included.unit_amount === 0 &&
    (over?.up_to === null || over?.up_to === undefined) &&
    over?.unit_amount_decimal === overageUnitAmount(rate)
  );
}

/** The tier boundary the shared overage price uses for one included TB cap. */
export function includedUnits(capTb: string): number {
  const [whole, frac = ''] = capTb.split('.');
  const micros = BigInt(whole ?? '0') * 1_000_000n + BigInt(`${frac}000000`.slice(0, 6));
  return Number((micros * 1000n + 500_000n) / 1_000_000n);
}

export function overageUnitAmount(centsPerTb: string): string {
  const micros = (BigInt(centsPerTb) * 1_000_000n + 500n) / 1000n;
  const whole = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/u, '');
  return fraction === '' ? whole.toString() : `${whole.toString()}.${fraction}`;
}
