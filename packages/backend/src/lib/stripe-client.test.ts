import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCustomersUpdate = vi.fn();
const constructed: Array<unknown> = [];

vi.mock('stripe', () => ({
  default: class {
    constructor(_key: string, options?: unknown) {
      constructed.push(options);
    }
    customers = { update: mockCustomersUpdate };
  },
}));

vi.mock('sst', () => ({
  Resource: {
    StripeSecretKey: { value: 'sk_test_fake' },
    StripePriceId: { value: 'price_test_fake' },
  },
}));

import {
  TRIAL_CHANGE_STRIPE_TIMEOUT_MS,
  getTrialChangeStripeClient,
  updateCustomerMetadata,
} from './stripe-client.ts';

describe('updateCustomerMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCustomersUpdate.mockResolvedValue({});
  });

  it('delegates to stripe.customers.update with metadata wrapper', async () => {
    await updateCustomerMetadata('cus_x', { foo: 'bar' });

    expect(mockCustomersUpdate).toHaveBeenCalledOnce();
    expect(mockCustomersUpdate).toHaveBeenCalledWith('cus_x', {
      metadata: { foo: 'bar' },
    });
  });
});

describe('getTrialChangeStripeClient', () => {
  it('bounds each Stripe call so two of them fit in the 30 second Lambda', () => {
    getTrialChangeStripeClient();

    expect(TRIAL_CHANGE_STRIPE_TIMEOUT_MS * 2).toBeLessThan(30_000);
    expect(constructed).toContainEqual({
      timeout: TRIAL_CHANGE_STRIPE_TIMEOUT_MS,
      maxNetworkRetries: 0,
    });
  });
});
