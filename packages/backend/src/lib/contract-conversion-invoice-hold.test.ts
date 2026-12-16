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
  holdCreatedInvoice,
  holdInvokeBudgetMs,
  holdInvokeFailure,
  maybeHoldConversionInvoice,
} from './contract-conversion-invoice-hold.ts';
import { loadInvoiceLines } from './contract-conversion-invoice-match.ts';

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

describe('holdCreatedInvoice', () => {
  const retrieveSubscription = async () =>
    ({
      metadata: { filone_conversion_id: 'cc_any', orgId: 'any-org' },
    }) as unknown as Stripe.Subscription;

  async function failedHold(response: { FunctionError?: string; Payload?: Buffer }) {
    mockLambdaSend.mockResolvedValue(response);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const invoker = conversionHoldInvoker('ContractConversion');
    await expect(
      maybeHoldConversionInvoice(invoice('sub_new'), { ...invoker, retrieveSubscription }),
    ).rejects.toThrow(/hold_invoice failed:/u);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription,
      }),
    ).rejects.toThrow(/hold_invoice failed:/u);
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    warn.mockRestore();
    return reasons;
  }

  it('alerts hold_invoke_failed when the error text is first_invoice_not_held', async () => {
    mockLambdaSend.mockRejectedValue(new Error('first_invoice_not_held'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription,
      }),
    ).rejects.toThrow('first_invoice_not_held');
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    expect(reasons).toStrictEqual(['hold_invoke_failed']);
    warn.mockRestore();
  });

  it('throws when the invoke reports FunctionError Unhandled', async () => {
    const reasons = await failedHold({
      FunctionError: 'Unhandled',
      Payload: Buffer.from(JSON.stringify({ errorMessage: 'secret-payload' })),
    });
    expect(reasons).toContain('hold_invoke_failed');
    expect(reasons).not.toContain('first_invoice_not_held');
    expect(JSON.stringify(reasons)).not.toContain('secret-payload');
  });

  it('throws when the invoke body is a timeout', async () => {
    const reasons = await failedHold({
      Payload: Buffer.from(
        JSON.stringify({
          errorType: 'Sandbox.Timedout',
          errorMessage: 'Task timed out after 3.00 seconds',
        }),
      ),
    });
    expect(reasons).toContain('hold_invoke_failed');
    expect(reasons).not.toContain('first_invoice_not_held');
    expect(JSON.stringify(reasons)).not.toContain('Task timed out');
  });

  it('surfaces the refusal code when the invoke returns ok false', async () => {
    const reasons = await failedHold({
      Payload: Buffer.from(JSON.stringify({ ok: false, code: 'invoice_not_held' })),
    });
    expect(reasons).toContain('invoice_not_held');
    expect(reasons).not.toContain('first_invoice_not_held');
  });

  it('alerts a clean incomplete body and does not throw', async () => {
    mockLambdaSend.mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ ok: true })) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription,
      }),
    ).resolves.toBeUndefined();
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    warn.mockRestore();
    expect(reasons).toContain('hold_incomplete');
    expect(reasons).not.toContain('first_invoice_not_held');
  });

  it('throws when the conversion function name is unset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: undefined,
        retrieveSubscription,
      }),
    ).rejects.toThrow('hold_invoice failed: unconfigured');
    expect(mockLambdaSend).not.toHaveBeenCalled();
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    expect(reasons).toStrictEqual(['hold_invoke_failed']);
    warn.mockRestore();
  });

  it('does not raise first_invoice_not_held when the mismatch alert throws', async () => {
    mockLambdaSend.mockResolvedValue({
      Payload: Buffer.from(
        JSON.stringify({
          ok: true,
          action: 'hold_invoice',
          held: false,
          invoiceId: 'in_any',
          alert: 'stripe_already_invoiced',
        }),
      ),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('alert down');
    });
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription,
      }),
    ).rejects.toThrow('alert down');
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    expect(reasons).toStrictEqual(['stripe_already_invoiced']);
    warn.mockRestore();
  });

  it('uses neutral text when a later invoice invoke fails without a first-invoice id', async () => {
    mockLambdaSend.mockResolvedValue({
      FunctionError: 'Unhandled',
      Payload: Buffer.from(
        JSON.stringify({
          errorType: 'Error',
          errorMessage: 'The later invoice was not held',
          trace: ['Error: The later invoice was not held', '    at Runtime.handler'],
        }),
      ),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription,
      }),
    ).rejects.toThrow('hold_invoice failed: Unhandled');
    const alerts = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => call[1] as { reason?: string; kind?: string });
    expect(alerts.map((alert) => alert.reason)).toStrictEqual(['hold_invoke_failed']);
    expect(alerts.map((alert) => alert.kind)).toStrictEqual(['hold_invoke_failed']);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('later invoice');
    warn.mockRestore();
  });

  it('reads the remaining time after the subscription lookup', async () => {
    mockLambdaSend.mockResolvedValue({
      Payload: Buffer.from(
        JSON.stringify({
          ok: true,
          action: 'hold_invoice',
          held: true,
          invoiceId: 'in_any',
        }),
      ),
    });
    let lookedUp = false;
    const remaining = vi.fn(() => {
      expect(lookedUp).toBe(true);
      return 60_000;
    });
    await holdCreatedInvoice(invoice('sub_new'), {
      functionName: 'ContractConversion',
      retrieveSubscription: async () => {
        lookedUp = true;
        return {
          metadata: { filone_conversion_id: 'cc_any', orgId: 'any-org' },
        } as unknown as Stripe.Subscription;
      },
      remainingMs: remaining,
    });
    expect(remaining).toHaveBeenCalledTimes(1);
  });

  it('keeps the alert when the held invoice is not the event invoice', async () => {
    mockLambdaSend.mockResolvedValue({
      Payload: Buffer.from(
        JSON.stringify({
          ok: true,
          action: 'hold_invoice',
          held: false,
          invoiceId: 'in_selected',
          eventInvoiceId: 'in_any',
          alert: 'stripe_already_invoiced',
        }),
      ),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await holdCreatedInvoice(invoice('sub_new'), {
      functionName: 'ContractConversion',
      retrieveSubscription,
    });
    const reasons = warn.mock.calls
      .filter((call) => call[0] === '[contract-billing] alert')
      .map((call) => (call[1] as { reason?: string }).reason);
    expect(reasons).toStrictEqual(['stripe_already_invoiced']);
    warn.mockRestore();
  });

  it('budgets the invoke from the worker remaining time', () => {
    expect(holdInvokeBudgetMs(undefined)).toBe(45_000);
    expect(holdInvokeBudgetMs(60_000)).toBe(45_000);
    expect(holdInvokeBudgetMs(20_000)).toBe(5_000);
    expect(() => holdInvokeBudgetMs(1_500)).toThrow('hold_invoice failed: timeout');
  });

  it('rethrows a self-serve subscription read failure and does not alert', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      holdCreatedInvoice(invoice('sub_new'), {
        functionName: 'ContractConversion',
        retrieveSubscription: async () => {
          throw new Error('stripe down');
        },
      }),
    ).rejects.toThrow('stripe down');
    expect(warn).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('loadInvoiceLines', () => {
  it('refuses a page whose has_more is not a boolean', async () => {
    await expect(
      loadInvoiceLines(
        {
          id: 'in_any',
          lines: { data: [{ id: 'il_one', amount: 1 }], has_more: true },
        } as unknown as Stripe.Invoice,
        {
          stripe: {
            invoices: {
              listLineItems: (() => {
                const pages = [
                  { data: [{ id: 'il_two', amount: 1 }], has_more: 'yes' as const },
                  { data: [{ id: 'il_three', amount: 1 }], has_more: false as const },
                ];
                return async () => pages.shift();
              })(),
            },
          },
        } as never,
      ),
    ).rejects.toMatchObject({ code: 'invoice_mismatch' });
  });

  it('refuses a first page that is missing lines or has_more', async () => {
    const deps = { stripe: { invoices: { listLineItems: async () => ({}) } } } as never;
    await expect(loadInvoiceLines({ id: 'in_any' } as Stripe.Invoice, deps)).rejects.toMatchObject({
      code: 'invoice_mismatch',
    });
    await expect(
      loadInvoiceLines({ id: 'in_any', lines: { data: [] } } as unknown as Stripe.Invoice, deps),
    ).rejects.toMatchObject({ code: 'invoice_mismatch' });
  });
});
