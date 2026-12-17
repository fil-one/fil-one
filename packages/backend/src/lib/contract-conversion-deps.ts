// What the conversion function is allowed to touch.
//
// The Stripe port is the part 1 reader plus the writes this function makes.
// It has no method that voids, deletes, or marks an invoice uncollectible.

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type Stripe from 'stripe';

import type { ContractStripeReader } from './contract-conversion.ts';
import type { ReusablePrice } from './contract-conversion-prices.ts';

export interface ConversionStripe extends ContractStripeReader {
  customers: ContractStripeReader['customers'] & {
    update(
      id: string,
      params: {
        email?: string;
        metadata?: Record<string, string>;
        invoice_settings?: { default_payment_method: string };
      },
    ): Promise<Stripe.Customer>;
    listTaxIds(
      id: string,
      params?: { limit?: number; starting_after?: string },
    ): Promise<{ data: { id?: string; type: string; value: string }[]; has_more: boolean }>;
    createTaxId(id: string, params: { type: string; value: string }): Promise<unknown>;
  };
  subscriptions: ContractStripeReader['subscriptions'] & {
    list(params: {
      customer: string;
      status: 'all';
      limit: number;
      starting_after?: string;
    }): Promise<{ data: Stripe.Subscription[]; has_more: boolean }>;
    create(
      params: Record<string, unknown>,
      options?: { idempotencyKey?: string },
    ): Promise<Stripe.Subscription>;
    update(id: string, params: Record<string, unknown>): Promise<Stripe.Subscription>;
    cancel(
      id: string,
      params: { invoice_now: boolean; prorate: boolean },
    ): Promise<Stripe.Subscription>;
  };
  invoices: ContractStripeReader['invoices'] & {
    retrieve(id: string, params?: { expand?: string[] }): Promise<Stripe.Invoice>;
    listLineItems(
      id: string,
      params?: { limit?: number; starting_after?: string },
    ): Promise<{ data: Stripe.InvoiceLineItem[]; has_more: boolean }>;
    create(
      params: Record<string, unknown>,
      options?: { idempotencyKey?: string },
    ): Promise<Stripe.Invoice>;
    update(
      id: string,
      params: { auto_advance?: boolean; metadata?: Record<string, string> },
    ): Promise<Stripe.Invoice>;
    finalizeInvoice(id: string, params?: { auto_advance?: boolean }): Promise<Stripe.Invoice>;
    sendInvoice(id: string, options?: { idempotencyKey?: string }): Promise<Stripe.Invoice>;
    pay(
      id: string,
      params?: { payment_method?: string },
      options?: { idempotencyKey?: string },
    ): Promise<Stripe.Invoice>;
    listPayments(
      id: string,
      params?: { limit?: number; starting_after?: string },
    ): Promise<{
      data: {
        id?: string;
        status?: string;
        payment?: { payment_intent?: unknown; charge?: unknown };
      }[];
      has_more: boolean;
    }>;
  };
  invoiceItems: {
    create(
      params: Record<string, unknown>,
      options?: { idempotencyKey?: string },
    ): Promise<unknown>;
  };
  prices: {
    list(params: {
      lookup_keys: string[];
      limit: number;
      expand?: string[];
      starting_after?: string;
    }): Promise<{ data: ReusablePrice[]; has_more: boolean }>;
  };
  charges: {
    retrieve(id: string): Promise<{
      id: string;
      status?: string;
      amount?: number;
      amount_captured?: number;
      payment_method?: string | { id?: string } | null;
    }>;
  };
  paymentIntents: {
    retrieve(id: string): Promise<{
      id: string;
      status: string;
      amount?: number;
      amount_received?: number;
      payment_method?: string | { id?: string } | null;
    }>;
  };
  paymentMethods: {
    retrieve(id: string): Promise<{
      id: string;
      type: string;
      customer: string | { id: string } | null;
      card?: { exp_month: number; exp_year: number } | null;
    }>;
  };
  events: {
    list(params: {
      type: string;
      limit: number;
      created?: { gte: number };
      starting_after?: string;
    }): Promise<{
      data: {
        id?: string;
        type?: string;
        created?: number;
        data?: { object?: { id?: string } };
      }[];
      has_more: boolean;
    }>;
  };
  billing: {
    meters: ContractStripeReader['billing']['meters'] & {
      list(params: { limit: number; starting_after?: string }): Promise<{
        data: { id: string; event_name: string; status: string }[];
        has_more: boolean;
      }>;
    };
  };
}

export interface ContractConversionDeps {
  now: Date;
  /** A fresh clock read before the anchor check and subscriptions.create. Tests advance it. */
  clock?: () => Date;
  dynamo: DynamoDBClient;
  billingTableName: string;
  userInfoTableName: string;
  stripe: ConversionStripe;
  isResourceMissing: (error: unknown) => boolean;
  meterEventName: string;
  selfServePriceId?: string;
  applyEnabled: boolean;
  /** Card-contract apply stays off until the first-invoice hold is proven. */
  cardConversionEnabled: boolean;
  /** Signs the Checkout setup link. Absent means the preview has no link. */
  cardSetupTokenSecret?: string;
  cardSetupBaseUrl?: string;
  /** People who may request a preview. Production is pinned empty until Dom's id is set. */
  allowlist: readonly string[];
  /** People who may approve or release. Production is only Dom, and stays empty until his id is pinned. */
  approverAllowlist: readonly string[];
  /** People who may request the approved comp. Empty on every stage until one is pinned. */
  compAllowlist: readonly string[];
  setTenantsActive: (orgId: string) => Promise<void>;
  newId: () => string;
  /** Tests throw at the start of this step, before it writes. */
  failAtStep?: string;
  /** Tests throw a generic error inside the step, after the claim. */
  failGenericAtStep?: string;
}

export interface ContractActorInput {
  id: string;
  email?: string;
}
