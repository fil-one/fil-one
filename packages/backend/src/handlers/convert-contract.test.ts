import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sstResourceMock } from '../test/sst-resource-mock.ts';

const mockStripeClient = vi.fn(() => ({
  customers: { retrieve: vi.fn() },
}));

vi.mock('sst', () => sstResourceMock());
vi.mock('../lib/stripe-client.ts', () => ({
  getContractConversionStripeClient: () => mockStripeClient(),
  isStripeResourceMissing: () => false,
}));

import { readFreshClock } from '../lib/contract-conversion-clock.ts';
import { handler, handlerDependencies } from './convert-contract.ts';

describe('convert-contract handler', () => {
  beforeEach(() => {
    mockStripeClient.mockClear();
    process.env.BILLING_TABLE_NAME = 'BillingTable';
    process.env.USER_INFO_TABLE_NAME = 'UserInfoTable';
    process.env.STRIPE_METER_EVENT_NAME = 'gb_month_meter';
    process.env.CONTRACT_CONVERSION_APPLY_ENABLED = 'false';
    process.env.CONTRACT_CONVERSION_ALLOWLIST = '';
  });

  it('refuses an unknown field before constructing the Stripe client', async () => {
    const result = await handler({ action: 'preview', orgId: 'any-org', unexpected: true });
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_input',
      message: 'Unknown field: unexpected.',
      reasons: [{ code: 'invalid_input', message: 'Unknown field: unexpected.' }],
    });
    expect(mockStripeClient.mock.calls).toStrictEqual([]);
  });

  it('refuses apply while the switch is off', async () => {
    const result = await handler({
      action: 'apply',
      orgId: 'any-org',
      backendConversionId: 'cc_any',
      backendPreviewHash: 'a'.repeat(64),
      requester: { id: 'requester-1' },
      approver: { id: 'approver-1' },
      attempt: 1,
    });
    expect(result).toMatchObject({ ok: false, code: 'apply_disabled' });
  });

  it('reads a fresh clock from the handler dependencies', () => {
    expect(handlerDependencies().clock).toBe(readFreshClock);
  });
});
