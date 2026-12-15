import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';

import { maybeHoldConversionInvoice } from './contract-conversion-invoice-hold.ts';

function invoice(subscriptionId: string | undefined): Stripe.Invoice {
  return {
    id: 'in_any',
    parent: subscriptionId ? { subscription_details: { subscription: subscriptionId } } : undefined,
  } as Stripe.Invoice;
}

describe('maybeHoldConversionInvoice', () => {
  it('invokes hold_invoice with the conversion id stored on the subscription', async () => {
    const invoke = vi.fn();
    await maybeHoldConversionInvoice(invoice('sub_new'), {
      enabled: true,
      // The helper reads metadata only. The rest of a subscription is unused.
      retrieveSubscription: async () =>
        ({
          metadata: { filone_conversion_id: 'cc_any', orgId: 'any-org' },
        }) as unknown as Stripe.Subscription,
      invoke,
    });
    expect(invoke.mock.calls).toStrictEqual([
      [{ orgId: 'any-org', backendConversionId: 'cc_any', invoiceId: 'in_any' }],
    ]);
  });

  it('does not invoke when the conversion function name is unset', async () => {
    const invoke = vi.fn();
    await maybeHoldConversionInvoice(invoice('sub_new'), {
      enabled: false,
      retrieveSubscription: async () => {
        throw new Error('should not retrieve');
      },
      invoke,
    });
    expect(invoke.mock.calls).toStrictEqual([]);
  });

  it('does not invoke a subscription that is not a conversion', async () => {
    const invoke = vi.fn();
    await maybeHoldConversionInvoice(invoice('sub_new'), {
      enabled: true,
      // The helper reads metadata only. The rest of a subscription is unused.
      retrieveSubscription: async () =>
        ({ metadata: { orgId: 'any-org' } }) as unknown as Stripe.Subscription,
      invoke,
    });
    expect(invoke.mock.calls).toStrictEqual([]);
  });

  it('does not invoke an invoice with no subscription', async () => {
    const invoke = vi.fn();
    await maybeHoldConversionInvoice(invoice(undefined), {
      enabled: true,
      retrieveSubscription: async () => {
        throw new Error('should not retrieve');
      },
      invoke,
    });
    expect(invoke.mock.calls).toStrictEqual([]);
  });
});
