// The conversion's Stripe client, narrowed to the calls apply is allowed to make.
//
// Pay and send pass the payment method and the idempotency key through.
// Price list keeps interval count, tier flat amounts, and livemode so a
// mismatched or live price cannot look like a reusable test price.

import type Stripe from 'stripe';

import type { ConversionStripe } from './contract-conversion-deps.ts';

export function adaptStripe(stripe: Stripe): ConversionStripe {
  return {
    customers: {
      retrieve: (id) => stripe.customers.retrieve(id),
      update: (id, params) => stripe.customers.update(id, params),
      listTaxIds: (id, params) => stripe.customers.listTaxIds(id, params),
      // The form names the tax id type. Stripe rejects a type it does not know.
      createTaxId: (id, params) =>
        stripe.customers.createTaxId(id, params as Stripe.CustomerCreateTaxIdParams),
    },
    subscriptions: {
      retrieve: (id: string, params?: { expand?: string[] }) =>
        stripe.subscriptions.retrieve(id, params) as Promise<Stripe.Subscription>,
      list: (params) => stripe.subscriptions.list(params),
      create: (params, options) =>
        stripe.subscriptions.create(
          params as Stripe.SubscriptionCreateParams,
          idempotency(options?.idempotencyKey),
        ),
      update: (id: string, params: Record<string, unknown>) =>
        stripe.subscriptions.update(id, params as Stripe.SubscriptionUpdateParams),
      cancel: (id, params) => stripe.subscriptions.cancel(id, params),
    },
    subscriptionItems: { list: (params) => stripe.subscriptionItems.list(params) },
    invoices: {
      list: (params) => stripe.invoices.list(params),
      retrieve: (id, params) => stripe.invoices.retrieve(id, params),
      listLineItems: (id, params) => stripe.invoices.listLineItems(id, params),
      create: (params, options) =>
        stripe.invoices.create(
          params as Stripe.InvoiceCreateParams,
          idempotency(options?.idempotencyKey),
        ),
      update: (id, params) => stripe.invoices.update(id, params),
      finalizeInvoice: (id, params) => stripe.invoices.finalizeInvoice(id, params),
      sendInvoice: (id, options) =>
        stripe.invoices.sendInvoice(id, {}, idempotency(options?.idempotencyKey)),
      pay: (id, params, options) =>
        stripe.invoices.pay(id, params, idempotency(options?.idempotencyKey)),
      listPayments: (id, params) =>
        stripe.invoicePayments.list({
          invoice: id,
          limit: params?.limit,
          starting_after: params?.starting_after,
        }),
    },
    invoiceItems: {
      create: (params, options) =>
        stripe.invoiceItems.create(
          params as Stripe.InvoiceItemCreateParams,
          idempotency(options?.idempotencyKey),
        ),
    },
    prices: {
      list: async (params) => {
        const page = await stripe.prices.list(params);
        return { data: page.data.map(reusablePrice), has_more: page.has_more };
      },
    },
    charges: {
      retrieve: (id) => stripe.charges.retrieve(id),
    },
    paymentIntents: {
      retrieve: (id) => stripe.paymentIntents.retrieve(id),
    },
    paymentMethods: {
      retrieve: (id) => stripe.paymentMethods.retrieve(id),
    },
    events: {
      list: async (params) => {
        const page = await stripe.events.list({
          type: params.type,
          limit: params.limit,
          ...(params.created ? { created: params.created } : {}),
          ...(params.starting_after ? { starting_after: params.starting_after } : {}),
        });
        return {
          data: page.data.map((event) => ({
            id: event.id,
            type: event.type,
            created: event.created,
            data: {
              object: {
                id: eventObjectId(event.data.object),
              },
            },
          })),
          has_more: page.has_more,
        };
      },
    },
    billing: {
      meters: {
        retrieve: (id) => stripe.billing.meters.retrieve(id),
        list: (params) => stripe.billing.meters.list(params),
      },
    },
  };
}

function idempotency(key: string | undefined): { idempotencyKey: string } | undefined {
  return key ? { idempotencyKey: key } : undefined;
}

function eventObjectId(object: unknown): string | undefined {
  if (!object || typeof object !== 'object' || !('id' in object)) return undefined;
  const id = object.id;
  if (typeof id !== 'string' || id.trim() === '') return undefined;
  return id;
}

function reusablePrice(price: Stripe.Price) {
  return {
    id: price.id,
    active: price.active,
    livemode: price.livemode,
    lookup_key: price.lookup_key,
    currency: price.currency,
    unit_amount: price.unit_amount,
    unit_amount_decimal:
      price.unit_amount_decimal == null ? null : String(price.unit_amount_decimal),
    billing_scheme: price.billing_scheme,
    tiers_mode: price.tiers_mode,
    tiers: price.tiers?.map((tier) => ({
      up_to: tier.up_to,
      unit_amount: tier.unit_amount,
      unit_amount_decimal:
        tier.unit_amount_decimal == null ? null : String(tier.unit_amount_decimal),
      flat_amount: tier.flat_amount,
      flat_amount_decimal:
        tier.flat_amount_decimal == null ? null : String(tier.flat_amount_decimal),
    })),
    recurring: price.recurring
      ? {
          interval: price.recurring.interval,
          interval_count: price.recurring.interval_count,
          usage_type: price.recurring.usage_type,
          meter: typeof price.recurring.meter === 'string' ? price.recurring.meter : null,
        }
      : null,
  };
}
