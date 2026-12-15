// Reuse a contract price by its lookup key, or create it.
//
// The lookup key is the whole price spec, so a different amount, cadence,
// cap, or overage rate cannot reuse the wrong price. The self-serve price is
// never a match. Creating a price needs prices:write, which decision 30 does
// not grant; the call is here so a sandbox key can be widened later, and a
// missing permission fails the step instead of reusing the wrong price.

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { ConversionRecord } from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export async function ensureContractPrices(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): Promise<{ feePriceId: string; overagePriceId: string }> {
  const meterId = await activeMeterId(deps);
  const feePriceId = await ensurePrice(
    deps,
    record.material.prices.feeLookupKey,
    feeParams(record),
  );
  const overagePriceId = await ensurePrice(
    deps,
    record.material.prices.overageLookupKey,
    overageParams(record, meterId),
  );
  return { feePriceId, overagePriceId };
}

async function activeMeterId(deps: ContractConversionDeps): Promise<string> {
  const listed = await deps.stripe.billing.meters.list({ limit: 100 });
  const meter = listed.data.find(
    (item) => item.event_name === deps.meterEventName && item.status === 'active',
  );
  if (!meter) refuseConversion('meter_missing', 'The stage usage meter was not found.');
  return meter.id;
}

async function ensurePrice(
  deps: ContractConversionDeps,
  lookupKey: string,
  params: Record<string, unknown>,
): Promise<string> {
  const listed = await deps.stripe.prices.list({ lookup_keys: [lookupKey], limit: 10 });
  const found = listed.data.find(
    (price) => price.active !== false && price.lookup_key === lookupKey,
  );
  const id =
    found?.id ??
    (
      await deps.stripe.prices.create({
        ...params,
        lookup_key: lookupKey,
        transfer_lookup_key: true,
      })
    ).id;
  if (deps.selfServePriceId && id === deps.selfServePriceId) {
    refuseConversion('self_serve_price', 'The self-serve price cannot be reused for a contract.');
  }
  return id;
}

function feeParams(record: ConversionRecord): Record<string, unknown> {
  const terms = record.material.terms;
  return {
    currency: terms.currency,
    unit_amount: Number(terms.amountCents),
    recurring: {
      interval: terms.billingCadence === 'annual' ? 'year' : 'month',
      usage_type: 'licensed',
    },
    product_data: { name: 'Fil One contract fee' },
  };
}

function overageParams(record: ConversionRecord, meterId: string): Record<string, unknown> {
  const rate = record.material.charges.overageCentsPerTbMonth;
  const recurring = { interval: 'month', usage_type: 'metered', meter: meterId };
  const product = { name: 'Fil One contract overage' };
  if (rate === '0') {
    return {
      currency: record.material.terms.currency,
      unit_amount: 0,
      recurring,
      product_data: product,
    };
  }
  return {
    currency: record.material.terms.currency,
    billing_scheme: 'tiered',
    tiers_mode: 'graduated',
    recurring,
    product_data: product,
    tiers: [
      { up_to: capGb(record.material.extras.capTb), unit_amount: 0 },
      { up_to: 'inf', unit_amount_decimal: centsPerGb(rate) },
    ],
  };
}

function capGb(capTb: string): number {
  const [whole, frac = ''] = capTb.split('.');
  const micros = BigInt(whole ?? '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
  return Number((micros * 1000n + 500_000n) / 1_000_000n);
}

function centsPerGb(centsPerTb: string): string {
  const micros = (BigInt(centsPerTb) * 1_000_000n + 500n) / 1000n;
  const whole = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/u, '');
  return fraction === '' ? whole.toString() : `${whole.toString()}.${fraction}`;
}
