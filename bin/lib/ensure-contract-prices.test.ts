import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  assertStripeTestModeKey,
  foundPriceProblem,
} from '@filone/backend/src/lib/contract-conversion-prices.ts';

describe('contract price setup', () => {
  it('refuses a live key and accepts a test-mode key', () => {
    expect(() => assertStripeTestModeKey('sk_live_example')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('rk_live_example')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('sk_test_example')).not.toThrow();
    expect(() => assertStripeTestModeKey('rk_test_example')).not.toThrow();
  });

  it('rejects a live price and names a mismatched existing price', () => {
    const spec = {
      currency: 'usd',
      unitAmount: 120000,
      interval: 'month',
      usageType: 'licensed' as const,
    };
    expect(
      foundPriceProblem(
        {
          id: 'price_live',
          livemode: true,
          currency: 'usd',
          unit_amount: 120000,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
        spec,
      ),
    ).toBe('livemode is not false');
    expect(
      foundPriceProblem(
        {
          id: 'price_other',
          livemode: false,
          currency: 'eur',
          unit_amount: 120000,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
        spec,
      ),
    ).toBe('currency');
    expect(
      foundPriceProblem(
        {
          id: 'price_ok',
          livemode: false,
          currency: 'usd',
          unit_amount: 120000,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        },
        spec,
      ),
    ).toBeUndefined();
  });

  it('keeps price creation out of the conversion', () => {
    const source = readFileSync(
      new URL('../../packages/backend/src/lib/contract-conversion-prices.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('prices.create');
    expect(source).not.toContain('product_data');
  });
});
