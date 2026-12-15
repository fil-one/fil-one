// What the conversion function is allowed to touch.
//
// The Stripe port is the part 1 reader plus the writes this function makes.
// It has no method that voids, deletes, or marks an invoice uncollectible.

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type Stripe from 'stripe';

import type { ContractStripeReader } from './contract-conversion.ts';

export interface ConversionStripe extends ContractStripeReader {
  customers: ContractStripeReader['customers'] & {
    update(
      id: string,
      params: { email?: string; metadata?: Record<string, string> },
    ): Promise<Stripe.Customer>;
    listTaxIds(id: string): Promise<{ data: { type: string; value: string }[] }>;
    createTaxId(id: string, params: { type: string; value: string }): Promise<unknown>;
  };
  subscriptions: ContractStripeReader['subscriptions'] & {
    list(params: {
      customer: string;
      status: 'all';
      limit: number;
      starting_after?: string;
    }): Promise<{ data: Stripe.Subscription[]; has_more: boolean }>;
    create(params: Record<string, unknown>): Promise<Stripe.Subscription>;
    update(id: string, params: Record<string, unknown>): Promise<Stripe.Subscription>;
    cancel(
      id: string,
      params: { invoice_now: boolean; prorate: boolean },
    ): Promise<Stripe.Subscription>;
  };
  invoices: ContractStripeReader['invoices'] & {
    retrieve(id: string): Promise<Stripe.Invoice>;
    create(params: Record<string, unknown>): Promise<Stripe.Invoice>;
    update(id: string, params: { auto_advance: boolean }): Promise<Stripe.Invoice>;
    finalizeInvoice(id: string): Promise<Stripe.Invoice>;
    sendInvoice(id: string): Promise<Stripe.Invoice>;
  };
  invoiceItems: {
    create(params: Record<string, unknown>): Promise<unknown>;
  };
  prices: {
    list(params: { lookup_keys: string[]; limit: number }): Promise<{
      data: { id: string; active?: boolean; lookup_key?: string | null }[];
    }>;
    create(params: Record<string, unknown>): Promise<{ id: string }>;
  };
  billing: {
    meters: ContractStripeReader['billing']['meters'] & {
      list(params: {
        limit: number;
      }): Promise<{ data: { id: string; event_name: string; status: string }[] }>;
    };
  };
}

export interface ContractConversionDeps {
  now: Date;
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
  allowlist: readonly string[];
  setTenantsActive: (orgId: string) => Promise<void>;
  newId: () => string;
  /** Tests throw at the start of this step, before it writes. */
  failAtStep?: string;
}

export interface ContractActorInput {
  id: string;
  email?: string;
}
