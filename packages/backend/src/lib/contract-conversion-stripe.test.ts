import { describe, expect, it } from 'vitest';

import { adaptStripe } from './contract-conversion-stripe.ts';

describe('adaptStripe', () => {
  it('passes pay and send arguments through and keeps price fields Stripe returned', async () => {
    const calls: unknown[] = [];
    const stripe = {
      invoices: {
        pay: async (id: string, params: unknown, options: unknown) => {
          calls.push(['pay', id, params, options]);
          return { id };
        },
        sendInvoice: async (id: string, params: unknown, options: unknown) => {
          calls.push(['send', id, params, options]);
          return { id };
        },
      },
      prices: {
        list: async () => ({
          data: [
            {
              id: 'price_any',
              active: true,
              livemode: false,
              lookup_key: 'filone_any',
              currency: 'usd',
              unit_amount: 1,
              unit_amount_decimal: '1',
              billing_scheme: 'tiered',
              tiers_mode: 'graduated',
              tiers: [
                {
                  up_to: 10,
                  unit_amount: 0,
                  unit_amount_decimal: '0',
                  flat_amount: 5,
                  flat_amount_decimal: '5',
                },
              ],
              recurring: {
                interval: 'month',
                interval_count: 3,
                usage_type: 'licensed',
                meter: null,
              },
            },
          ],
          has_more: false,
        }),
      },
    };
    const adapted = adaptStripe(stripe as never);
    await adapted.invoices.pay('in_1', { payment_method: 'pm_1' }, { idempotencyKey: 'pay-key' });
    await adapted.invoices.sendInvoice('in_1', { idempotencyKey: 'send-key' });
    const listed = await adapted.prices.list({ lookup_keys: ['filone_any'], limit: 1 });

    expect(calls).toStrictEqual([
      ['pay', 'in_1', { payment_method: 'pm_1' }, { idempotencyKey: 'pay-key' }],
      ['send', 'in_1', {}, { idempotencyKey: 'send-key' }],
    ]);
    expect(listed.data[0]).toMatchObject({
      livemode: false,
      recurring: { interval_count: 3 },
      tiers: [{ flat_amount: 5, flat_amount_decimal: '5' }],
    });
  });

  it('leaves a non-string invoice.sent id unset', async () => {
    const stripe = {
      events: {
        list: async () => ({
          data: [
            {
              id: 'evt_number',
              type: 'invoice.sent',
              created: 1,
              data: { object: { id: 12 } },
            },
            {
              id: 'evt_blank',
              type: 'invoice.sent',
              created: 2,
              data: { object: { id: '' } },
            },
            {
              id: 'evt_space',
              type: 'invoice.sent',
              created: 3,
              data: { object: { id: '   ' } },
            },
            {
              id: 'evt_text',
              type: 'invoice.sent',
              created: 4,
              data: { object: { id: 'in_any' } },
            },
          ],
          has_more: false,
        }),
      },
    };
    const adapted = adaptStripe(stripe as never);
    const page = await adapted.events.list({ type: 'invoice.sent', limit: 100 });
    expect(page.data.map((event) => event.data?.object?.id)).toStrictEqual([
      undefined,
      undefined,
      undefined,
      'in_any',
    ]);
  });
});
