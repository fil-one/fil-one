// Reuse a contract price that was created ahead of time.
//
// Decision 30 keeps the conversion key from writing prices or products. A
// missing price is a refusal, not a create. The lookup key is the whole spec,
// including the meter, so a different amount, cadence, cap, rate, or meter
// cannot reuse the wrong price. The self-serve price is never a match.
// `bin/ensure-contract-prices.ts` creates these prices in Stripe test mode.
// Live creation is a separate step and needs Dom's OK.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { collectStripePages, UnreadableStripePage } from './contract-conversion-pages.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface ReusablePrice {
  id: string;
  active?: boolean;
  livemode?: boolean;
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
    flat_amount?: number | null;
    flat_amount_decimal?: string | null;
  }[];
  recurring?: {
    interval?: string;
    interval_count?: number;
    usage_type?: string;
    meter?: string | null;
  } | null;
}

/** What a pre-created price has to match. `livemode` must be false. */
export interface ContractPriceSpec {
  currency: string;
  unitAmount: number | null;
  interval: string;
  usageType: 'licensed' | 'metered';
  meterId?: string;
  tiers?: {
    upTo: number | null;
    unitAmount: number | null;
    unitAmountDecimal: string | null;
    flatAmount: number | null;
  }[];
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
  let listed;
  try {
    listed = await collectStripePages((startingAfter) =>
      deps.stripe.billing.meters.list({
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('stripe_page_incomplete', 'The usage meter could not be read.');
    }
    throw error;
  }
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
  let listed;
  try {
    listed = await collectStripePages((startingAfter) =>
      deps.stripe.prices.list({
        lookup_keys: [lookupKey],
        limit: 100,
        expand: ['data.tiers'],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('stripe_page_incomplete', 'The price catalog could not be read.');
    }
    throw error;
  }
  // The Stripe key already selects the environment. A live price is reusable
  // when this conversion is running against live mode. The ensure script, not
  // this lookup, is what refuses to create live prices.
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
  return (
    priceShapeProblem(price, {
      currency: terms.currency,
      unitAmount: Number(terms.amountCents),
      interval: terms.billingCadence === 'annual' ? 'year' : 'month',
      usageType: 'licensed',
    }) === undefined
  );
}

export function overagePriceMatches(
  price: ReusablePrice,
  record: ConversionRecord,
  meterId: string,
): boolean {
  const rate = record.material.charges.overageCentsPerTbMonth;
  if (rate === '0') {
    return (
      priceShapeProblem(price, {
        currency: record.material.terms.currency,
        unitAmount: 0,
        interval: 'month',
        usageType: 'metered',
        meterId,
      }) === undefined
    );
  }
  return tieredOverageMatches(price, record, rate, meterId);
}

function tieredOverageMatches(
  price: ReusablePrice,
  record: ConversionRecord,
  rate: string,
  meterId: string,
): boolean {
  const includedUnitsForCap = includedUnits(record.material.extras.capTb);
  const problem = priceShapeProblem(price, {
    currency: record.material.terms.currency,
    unitAmount: null,
    interval: 'month',
    usageType: 'metered',
    meterId,
    tiers: [
      { upTo: includedUnitsForCap, unitAmount: 0, unitAmountDecimal: null, flatAmount: 0 },
      { upTo: null, unitAmount: null, unitAmountDecimal: overageUnitAmount(rate), flatAmount: 0 },
    ],
  });
  return problem === undefined;
}

/**
 * Why a price found by lookup key cannot be reused.
 *
 * A live-mode price is never a match. A mismatch names the field and leaves
 * the existing price unchanged.
 */
/** The shape both the conversion and the ensure script check. Live mode is separate. */
export function priceShapeProblem(
  price: ReusablePrice,
  spec: ContractPriceSpec,
): string | undefined {
  if (price.currency !== spec.currency) return 'currency';
  if ((price.recurring?.interval_count ?? 1) !== 1) return 'interval_count';
  if (price.recurring?.interval !== spec.interval) return 'interval';
  if (price.recurring?.usage_type !== spec.usageType) return 'usage_type';
  if (spec.meterId !== undefined && price.recurring?.meter !== spec.meterId) return 'meter';
  if (spec.tiers) return tierProblem(price, spec.tiers);
  if (price.unit_amount !== spec.unitAmount) return 'amount';
  return undefined;
}

export function foundPriceProblem(
  price: ReusablePrice,
  spec: ContractPriceSpec,
): string | undefined {
  if (price.livemode !== false) return 'livemode is not false';
  return priceShapeProblem(price, spec);
}

function tierProblem(
  price: ReusablePrice,
  tiers: NonNullable<ContractPriceSpec['tiers']>,
): string | undefined {
  if (price.billing_scheme !== 'tiered') return 'billing_scheme';
  if (price.tiers_mode !== 'graduated') return 'tiers_mode';
  const actual = price.tiers ?? [];
  if (actual.length !== tiers.length) return 'tiers';
  for (const [index, want] of tiers.entries()) {
    const problem = tierEntryProblem(actual[index], want);
    if (problem) return problem;
  }
  return undefined;
}

function tierEntryProblem(
  got: NonNullable<ReusablePrice['tiers']>[number] | undefined,
  want: NonNullable<ContractPriceSpec['tiers']>[number],
): string | undefined {
  if (!got) return 'tiers';
  if ((got.up_to ?? null) !== want.upTo) return 'tiers';
  if ((got.flat_amount ?? 0) !== (want.flatAmount ?? 0)) return 'flat_amount';
  if (!flatDecimalClear(got.flat_amount_decimal)) return 'flat_amount_decimal';
  if (want.unitAmount !== null && got.unit_amount !== want.unitAmount) return 'tier_amount';
  if (
    want.unitAmountDecimal !== null &&
    String(got.unit_amount_decimal ?? '') !== want.unitAmountDecimal
  ) {
    return 'tier_amount';
  }
  return undefined;
}

function flatDecimalClear(value: string | null | undefined): boolean {
  return value == null || value === '0' || value === '0.0';
}

/**
 * Graduated overage in cents for a usage quantity in the price's own units.
 *
 * The included tier is free. Usage above it is charged at that price's rate,
 * which is the rate on the subscription, not a second copy of the formula.
 */
export function graduatedOverageCents(price: ReusablePrice, usageUnits: number): string {
  if (!Number.isInteger(usageUnits) || usageUnits < 0) return '0';
  const tiers = price.tiers ?? [];
  let cursor = 0;
  let remaining = usageUnits;
  let micros = 0n;
  for (const tier of tiers) {
    const upTo = tier.up_to ?? Number.MAX_SAFE_INTEGER;
    const span = Math.min(remaining, Math.max(0, upTo - cursor));
    if (span > 0) {
      const rate = tier.unit_amount_decimal ?? String(tier.unit_amount ?? 0);
      micros += decimalMicros(rate) * BigInt(span);
      remaining -= span;
    }
    cursor = upTo;
    if (remaining <= 0) break;
  }
  return divideRoundHalfUp(micros, 1_000_000n).toString();
}

function decimalMicros(value: string): bigint {
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole || '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
}

function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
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
