import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { assertStripeTestModeKey } from '@filone/backend/src/lib/contract-conversion-prices.ts';

describe('contract price setup', () => {
  it('refuses a live key and accepts a test-mode key', () => {
    expect(() => assertStripeTestModeKey('sk_live_example')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('rk_live_example')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('')).toThrow(/test-mode/);
    expect(() => assertStripeTestModeKey('sk_test_example')).not.toThrow();
    expect(() => assertStripeTestModeKey('rk_test_example')).not.toThrow();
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
