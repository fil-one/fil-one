import { Resource } from 'sst';
import Stripe from 'stripe';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

declare const process: { env: Record<string, string | undefined> };

export interface BillingSecrets {
  STRIPE_SECRET_KEY: string;
  STRIPE_PRICE_ID: string;
}

// Module-level cache — reused across Lambda warm starts
let cachedStripe: Stripe | null = null;
let cachedWebhookSecret: string | null = null;

const ssm = new SSMClient({});

export function getBillingSecrets(): BillingSecrets {
  return {
    STRIPE_SECRET_KEY: Resource.StripeSecretKey.value,
    STRIPE_PRICE_ID: Resource.StripePriceId.value,
  };
}

export async function getWebhookSecret(): Promise<string> {
  if (cachedWebhookSecret) return cachedWebhookSecret;
  const result = await ssm.send(
    new GetParameterCommand({
      Name: process.env.STRIPE_WEBHOOK_SECRET_SSM_PATH!,
      WithDecryption: true,
    }),
  );
  cachedWebhookSecret = result.Parameter!.Value!;
  return cachedWebhookSecret;
}

export function getStripeClient(): Stripe {
  if (cachedStripe) return cachedStripe;
  cachedStripe = new Stripe(getBillingSecrets().STRIPE_SECRET_KEY);
  return cachedStripe;
}

/**
 * The SDK default is an 80s timeout and 2 retries, which cannot finish inside
 * the trial-change Lambda's 30s limit. Two calls at this timeout, with no
 * retry, stay under that limit and leave time for the billing transaction.
 */
export const TRIAL_CHANGE_STRIPE_TIMEOUT_MS = 8_000;

let cachedTrialChangeStripe: Stripe | null = null;

export function getTrialChangeStripeClient(): Stripe {
  if (cachedTrialChangeStripe) return cachedTrialChangeStripe;
  cachedTrialChangeStripe = new Stripe(Resource.StripeSecretKey.value, {
    timeout: TRIAL_CHANGE_STRIPE_TIMEOUT_MS,
    maxNetworkRetries: 0,
  });
  return cachedTrialChangeStripe;
}

/**
 * The restricted key used only by the contract conversion function.
 * Five seconds and no SDK retry, so a call that hangs cannot fill the
 * function's 60 second limit with retries. The value is read from
 * ContractConversionStripeKey and is never logged.
 */
export const CONTRACT_CONVERSION_STRIPE_TIMEOUT_MS = 5_000;

let cachedContractConversionStripe: Stripe | null = null;

export function getContractConversionStripeClient(): Stripe {
  if (cachedContractConversionStripe) return cachedContractConversionStripe;
  const key = Resource.ContractConversionStripeKey.value?.trim();
  if (!key || key === 'unset') {
    throw new Error(
      'Contract conversion is not configured. A required secret is unset, and the switches stay off.',
    );
  }
  cachedContractConversionStripe = new Stripe(key, {
    timeout: CONTRACT_CONVERSION_STRIPE_TIMEOUT_MS,
    maxNetworkRetries: 0,
  });
  return cachedContractConversionStripe;
}

export async function updateCustomerMetadata(
  customerId: string,
  metadata: Record<string, string>,
): Promise<void> {
  const stripe = getStripeClient();
  await stripe.customers.update(customerId, { metadata });
}

// Stripe SDK errors expose `code` on the error object; matches StripeInvalidRequestError 404s.
export function isStripeResourceMissing(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'resource_missing'
  );
}

export type CustomerExistence = 'deleted' | 'exists' | 'not-in-account';

/**
 * Distinguishes a customer that existed and was deleted from an id this
 * Stripe account has never seen (wrong key/account/mode). Deleted customers
 * stay retrievable as a `deleted: true` stub; only never-existing ids 404.
 * Returns 'exists' when the customer is alive — a resource_missing observed
 * elsewhere for it was transient/anomalous.
 */
export async function getCustomerExistence(customerId: string): Promise<CustomerExistence> {
  const stripe = getStripeClient();
  try {
    const customer = await stripe.customers.retrieve(customerId);
    return 'deleted' in customer && customer.deleted ? 'deleted' : 'exists';
  } catch (err) {
    if (isStripeResourceMissing(err)) return 'not-in-account';
    throw err;
  }
}
