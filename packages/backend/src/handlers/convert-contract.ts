// Invoke-only entry point for a contract conversion. There is no function URL
// and no API route. The Customer Usage Dashboard calls it with lambda:Invoke,
// once its role is allowed to. Apply and release stay off unless
// CONTRACT_CONVERSION_APPLY_ENABLED is exactly "true". Holding an invoice that
// is already waiting still runs while apply is off.
//
// Returns `{ ok: true, ... }` or `{ ok: false, code, message, reasons }`.
// A failed apply also returns the step and the attempt. A close refusal
// includes the attempt when the conversion was loaded.

import { Resource } from 'sst';

import { readFreshClock } from '../lib/contract-conversion-clock.ts';
import type { ContractConversionDeps } from '../lib/contract-conversion-deps.ts';
import { adaptStripe } from '../lib/contract-conversion-stripe.ts';
import {
  dispatchContractConversion,
  type ConversionOutcome,
} from '../lib/contract-conversion-dispatch.ts';
import { activateConversionTenants } from '../lib/contract-conversion-tenants.ts';
import { ContractConversionRefused } from '../lib/contract-conversion-terms.ts';
import { getDynamoClient } from '../lib/ddb-client.ts';
import { syncTenantStatusInProvisionedNetworks } from '../lib/region-helpers.ts';
import {
  getContractConversionStripeClient,
  isStripeResourceMissing,
} from '../lib/stripe-client.ts';

// AWS passes the Lambda context as the second argument. It is not the
// dependencies. dependencies() runs inside the try so a missing secret is the
// structured conversion_unconfigured refusal.
export async function handler(event: unknown, _context?: unknown): Promise<ConversionOutcome> {
  try {
    return await dispatchContractConversion(event, dependencies());
  } catch (error) {
    return refused(error);
  }
}

export async function handleWith(
  event: unknown,
  deps: ContractConversionDeps,
): Promise<ConversionOutcome> {
  try {
    return await dispatchContractConversion(event, deps);
  } catch (error) {
    return refused(error);
  }
}

function refused(error: unknown): ConversionOutcome {
  if (error instanceof ContractConversionRefused) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      reasons: error.reasons,
      ...(error.attempt !== undefined ? { attempt: error.attempt } : {}),
    };
  }
  throw error;
}

export function handlerDependencies() {
  return dependencies();
}

function dependencies() {
  const conversionKey = usableSecret(Resource.ContractConversionStripeKey.value);
  const cardSecret = usableSecret(Resource.ContractCardSetupTokenKey.value);
  if (!conversionKey || !cardSecret) {
    throw new ContractConversionRefused(
      'conversion_unconfigured',
      'Contract conversion is not configured. A required secret is unset, and the switches stay off.',
    );
  }
  // Built on first use, so a bad payload is refused before the Stripe client exists.
  let stripe: ReturnType<typeof adaptStripe> | undefined;
  return {
    now: new Date(),
    clock: readFreshClock,
    dynamo: getDynamoClient(),
    billingTableName: requiredEnv('BILLING_TABLE_NAME'),
    userInfoTableName: requiredEnv('USER_INFO_TABLE_NAME'),
    get stripe() {
      stripe ??= adaptStripe(getContractConversionStripeClient());
      return stripe;
    },
    isResourceMissing: isStripeResourceMissing,
    meterEventName: requiredEnv('STRIPE_METER_EVENT_NAME'),
    selfServePriceId: process.env.STRIPE_PRICE_ID,
    applyEnabled: process.env.CONTRACT_CONVERSION_APPLY_ENABLED === 'true',
    cardConversionEnabled: process.env.CONTRACT_CARD_CONVERSION_ENABLED === 'true',
    cardSetupTokenSecret: cardSecret,
    cardSetupBaseUrl: process.env.WEBSITE_URL,
    allowlist: splitList(process.env.CONTRACT_CONVERSION_ALLOWLIST),
    approverAllowlist: splitList(process.env.CONTRACT_CONVERSION_APPROVER_ALLOWLIST),
    compAllowlist: splitList(process.env.CONTRACT_CONVERSION_COMP_ALLOWLIST),
    setTenantsActive,
    newId: () => `cc_${crypto.randomUUID()}`,
  };
}

async function setTenantsActive(orgId: string): Promise<void> {
  await activateConversionTenants(orgId, syncTenantStatusInProvisionedNetworks);
}

function usableSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === 'unset') return undefined;
  return trimmed;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}
