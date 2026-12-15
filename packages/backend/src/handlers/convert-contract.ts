// Invoke-only entry point for a contract conversion. There is no function URL
// and no API route. The Customer Usage Dashboard calls it with lambda:Invoke,
// once its role is allowed to. Apply, release, and holding an invoice are
// switched off unless CONTRACT_CONVERSION_APPLY_ENABLED is exactly "true".
//
// Returns `{ ok: true, ... }` or `{ ok: false, code, message }`. A failed
// apply also returns the step and the attempt.

import type Stripe from 'stripe';
import { Resource } from 'sst';

import {
  applyContractConversion,
  closeContractConversion,
  handoffContractConversion,
  holdContractInvoice,
  releaseFirstInvoice,
  statusContractConversion,
  type ApplySuccess,
  type ConversionFailure,
  type StatusSuccess,
} from '../lib/contract-conversion-apply.ts';
import type { ConversionStripe } from '../lib/contract-conversion-deps.ts';
import {
  previewContractConversion,
  type PreviewSuccess,
} from '../lib/contract-conversion-preview.ts';
import { activateConversionTenants } from '../lib/contract-conversion-tenants.ts';
import { ContractConversionRefused } from '../lib/contract-conversion-terms.ts';
import { getDynamoClient } from '../lib/ddb-client.ts';
import { syncTenantStatusInProvisionedNetworks } from '../lib/region-helpers.ts';
import {
  getContractConversionStripeClient,
  isStripeResourceMissing,
} from '../lib/stripe-client.ts';

const PREVIEW_FIELDS = new Set([
  'action',
  'orgId',
  'mode',
  'requester',
  'terms',
  'billingEmail',
  'taxId',
  'capTb',
  'feeKind',
  'feeTiming',
]);
const APPLY_FIELDS = new Set([
  'action',
  'orgId',
  'backendConversionId',
  'backendPreviewHash',
  'requester',
  'approver',
  'attempt',
]);
const STATUS_FIELDS = new Set(['action', 'orgId', 'backendConversionId']);
const ACTOR_FIELDS = new Set(['action', 'orgId', 'backendConversionId', 'actor']);
const HOLD_FIELDS = new Set(['action', 'orgId', 'backendConversionId', 'invoiceId']);
const ACTOR_KEYS = new Set(['id', 'email']);

type ConversionOutcome =
  | PreviewSuccess
  | ApplySuccess
  | StatusSuccess
  | ConversionFailure
  | { ok: true };

export async function handler(event: unknown): Promise<ConversionOutcome> {
  try {
    return await dispatch(event);
  } catch (error) {
    if (error instanceof ContractConversionRefused) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
}

async function dispatch(event: unknown): Promise<ConversionOutcome> {
  if (!isRecord(event) || typeof event.action !== 'string') {
    refuse('action must be preview, apply, status, release, close, handoff, or hold_invoice.');
  }
  if (event.action === 'preview')
    return previewContractConversion(previewInput(event), dependencies());
  if (event.action === 'apply') return applyContractConversion(applyInput(event), dependencies());
  if (event.action === 'status')
    return statusContractConversion(idInput(event, STATUS_FIELDS), dependencies());
  if (event.action === 'release') return releaseFirstInvoice(actorInput(event), dependencies());
  if (event.action === 'close') return closeContractConversion(actorInput(event), dependencies());
  if (event.action === 'handoff')
    return handoffContractConversion(actorInput(event), dependencies());
  if (event.action === 'hold_invoice') return holdContractInvoice(holdInput(event), dependencies());
  refuse('action must be preview, apply, status, release, close, handoff, or hold_invoice.');
}

function previewInput(event: Record<string, unknown>) {
  rejectUnknown(event, PREVIEW_FIELDS);
  return {
    orgId: requireString(event.orgId, 'orgId'),
    mode: event.mode,
    requester: requireActor(event.requester, 'requester'),
    terms: event.terms,
    billingEmail: event.billingEmail,
    taxId: event.taxId,
    capTb: event.capTb,
    feeKind: event.feeKind,
    feeTiming: event.feeTiming,
  };
}

function applyInput(event: Record<string, unknown>) {
  rejectUnknown(event, APPLY_FIELDS);
  if (typeof event.attempt !== 'number' || !Number.isInteger(event.attempt)) {
    refuse('attempt must be an integer.');
  }
  return {
    orgId: requireString(event.orgId, 'orgId'),
    backendConversionId: requireString(event.backendConversionId, 'backendConversionId'),
    backendPreviewHash: requireString(event.backendPreviewHash, 'backendPreviewHash'),
    requester: requireActor(event.requester, 'requester'),
    approver: requireActor(event.approver, 'approver'),
    attempt: event.attempt,
  };
}

function idInput(event: Record<string, unknown>, fields: Set<string>) {
  rejectUnknown(event, fields);
  return {
    orgId: requireString(event.orgId, 'orgId'),
    backendConversionId: requireString(event.backendConversionId, 'backendConversionId'),
  };
}

function actorInput(event: Record<string, unknown>) {
  return { ...idInput(event, ACTOR_FIELDS), actor: requireActor(event.actor, 'actor') };
}

function holdInput(event: Record<string, unknown>) {
  rejectUnknown(event, HOLD_FIELDS);
  return {
    ...idInput(event, HOLD_FIELDS),
    invoiceId: requireString(event.invoiceId, 'invoiceId'),
  };
}

function dependencies() {
  return {
    now: new Date(),
    dynamo: getDynamoClient(),
    billingTableName: requiredEnv('BILLING_TABLE_NAME'),
    userInfoTableName: requiredEnv('USER_INFO_TABLE_NAME'),
    stripe: adaptStripe(getContractConversionStripeClient()),
    isResourceMissing: isStripeResourceMissing,
    meterEventName: requiredEnv('STRIPE_METER_EVENT_NAME'),
    selfServePriceId: process.env.STRIPE_PRICE_ID,
    applyEnabled: process.env.CONTRACT_CONVERSION_APPLY_ENABLED === 'true',
    cardConversionEnabled: process.env.CONTRACT_CARD_CONVERSION_ENABLED === 'true',
    cardSetupTokenSecret: Resource.ContractCardSetupTokenKey.value,
    cardSetupBaseUrl: process.env.WEBSITE_URL,
    allowlist: splitList(process.env.CONTRACT_CONVERSION_ALLOWLIST),
    approverAllowlist: splitList(process.env.CONTRACT_CONVERSION_APPROVER_ALLOWLIST),
    setTenantsActive,
    newId: () => `cc_${crypto.randomUUID()}`,
  };
}

async function setTenantsActive(orgId: string): Promise<void> {
  await activateConversionTenants(orgId, syncTenantStatusInProvisionedNetworks);
}

function adaptStripe(stripe: Stripe): ConversionStripe {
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
      retrieve: (id: string) => stripe.subscriptions.retrieve(id) as Promise<Stripe.Subscription>,
      list: (params) => stripe.subscriptions.list(params),
      create: (params) => stripe.subscriptions.create(params as Stripe.SubscriptionCreateParams),
      update: (id: string, params: Record<string, unknown>) =>
        stripe.subscriptions.update(id, params as Stripe.SubscriptionUpdateParams),
      cancel: (id, params) => stripe.subscriptions.cancel(id, params),
    },
    subscriptionItems: { list: (params) => stripe.subscriptionItems.list(params) },
    invoices: {
      list: (params) => stripe.invoices.list(params),
      retrieve: (id) => stripe.invoices.retrieve(id),
      create: (params, options) =>
        stripe.invoices.create(
          params as Stripe.InvoiceCreateParams,
          options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined,
        ),
      update: (id, params) => stripe.invoices.update(id, params),
      finalizeInvoice: (id) => stripe.invoices.finalizeInvoice(id),
      sendInvoice: (id) => stripe.invoices.sendInvoice(id),
      pay: (id) => stripe.invoices.pay(id),
    },
    invoiceItems: {
      create: (params, options) =>
        stripe.invoiceItems.create(
          params as Stripe.InvoiceItemCreateParams,
          options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined,
        ),
    },
    prices: {
      list: async (params) => {
        const page = await stripe.prices.list(params);
        return {
          data: page.data.map((price) => ({
            id: price.id,
            active: price.active,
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
            })),
            recurring: price.recurring
              ? {
                  interval: price.recurring.interval,
                  usage_type: price.recurring.usage_type,
                  meter: typeof price.recurring.meter === 'string' ? price.recurring.meter : null,
                }
              : null,
          })),
          has_more: page.has_more,
        };
      },
    },
    paymentMethods: {
      retrieve: (id) => stripe.paymentMethods.retrieve(id),
    },
    billing: {
      meters: {
        retrieve: (id) => stripe.billing.meters.retrieve(id),
        list: (params) => stripe.billing.meters.list(params),
      },
    },
  };
}

function requireActor(value: unknown, field: string): { id: string; email?: string } {
  if (!isRecord(value)) refuse(`${field} must be an object with an id.`);
  const unknown = Object.keys(value).filter((key) => !ACTOR_KEYS.has(key));
  if (unknown.length > 0) refuse(`Unknown ${field} field: ${unknown.join(', ')}.`);
  if (typeof value.id !== 'string' || value.id.trim() === '') refuse(`${field}.id is required.`);
  if (value.email !== undefined && typeof value.email !== 'string')
    refuse(`${field}.email must be a string.`);
  return {
    id: value.id.trim(),
    ...(typeof value.email === 'string' ? { email: value.email } : {}),
  };
}

function rejectUnknown(event: Record<string, unknown>, allowed: Set<string>): void {
  const unknown = Object.keys(event).filter((key) => !allowed.has(key));
  if (unknown.length > 0) refuse(`Unknown field: ${unknown.join(', ')}.`);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') refuse(`${field} must be a string.`);
  return value;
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

function refuse(message: string): never {
  throw new ContractConversionRefused('invalid_input', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
