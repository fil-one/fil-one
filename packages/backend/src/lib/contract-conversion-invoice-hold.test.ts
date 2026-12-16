import type Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';

const mockLambdaSend = vi.fn();

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class {
    send(command: unknown) {
      return mockLambdaSend(command);
    }
  },
  InvokeCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

import {
  conversionHoldInvoker,
  holdInvokeFailure,
  maybeHoldConversionInvoice,
} from './contract-conversion-invoice-hold.ts';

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

describe('holdInvokeFailure', () => {
  it('fails the event when the invoke errors or returns ok false', () => {
    expect(holdInvokeFailure('Unhandled', undefined)).toBe('Unhandled');
    expect(holdInvokeFailure(undefined, undefined)).toBe('hold_invoice returned no body');
    expect(
      holdInvokeFailure(
        undefined,
        Buffer.from(JSON.stringify({ ok: false, code: 'invoice_not_draft' })),
      ),
    ).toBe('invoice_not_draft');
    expect(holdInvokeFailure(undefined, Buffer.from(JSON.stringify({ ok: true })))).toBeUndefined();
  });

  it('fails the webhook event when the invoke returns ok false', async () => {
    mockLambdaSend.mockResolvedValue({
      Payload: Buffer.from(JSON.stringify({ ok: false, code: 'invoice_not_draft' })),
    });
    const hold = conversionHoldInvoker('ContractConversion');
    await expect(
      maybeHoldConversionInvoice(invoice('sub_new'), {
        ...hold,
        retrieveSubscription: async () =>
          ({
            metadata: { filone_conversion_id: 'cc_any', orgId: 'any-org' },
          }) as unknown as Stripe.Subscription,
      }),
    ).rejects.toThrow('hold_invoice failed: invoice_not_draft');
  });

  it('alerts when the invoke body does not say whether the invoice was held', async () => {
    mockLambdaSend.mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ ok: true })) });
    const hold = conversionHoldInvoker('ContractConversion');
    await expect(
      maybeHoldConversionInvoice(invoice('sub_new'), {
        ...hold,
        retrieveSubscription: async () =>
          ({
            metadata: { filone_conversion_id: 'cc_any', orgId: 'any-org' },
          }) as unknown as Stripe.Subscription,
      }),
    ).resolves.toMatchObject({ alert: 'hold_incomplete', invoiceId: 'in_any' });
  });
});
