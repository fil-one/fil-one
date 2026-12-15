// invoice.created for a subscription this conversion created.
//
// The Stripe worker reads the subscription with the app key, which is allowed,
// and invokes this function to do the write. The write stays behind the apply
// switch. A later invoice is left alone once the first one is recorded.

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type Stripe from 'stripe';

import { CONTRACT_CONVERSION_METADATA_KEY } from './contract-conversion-terms.ts';

export async function maybeHoldConversionInvoice(
  invoice: Stripe.Invoice,
  deps: {
    enabled: boolean;
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    invoke: (payload: {
      orgId: string;
      backendConversionId: string;
      invoiceId: string;
    }) => Promise<void>;
  },
): Promise<void> {
  if (!deps.enabled) return;
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId || !invoice.id) return;
  const subscription = await deps.retrieveSubscription(subscriptionId);
  const conversionId = subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY];
  const orgId = subscription.metadata?.orgId;
  if (!conversionId || !orgId) return;
  await deps.invoke({ orgId, backendConversionId: conversionId, invoiceId: invoice.id });
}

export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const parent = invoice.parent?.subscription_details?.subscription;
  const legacy = (invoice as { subscription?: string | { id: string } | null }).subscription;
  return idOf(parent) ?? idOf(legacy);
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string')
    return value.id;
  return undefined;
}

export function conversionHoldInvoker(functionName: string | undefined): {
  enabled: boolean;
  invoke: (payload: {
    orgId: string;
    backendConversionId: string;
    invoiceId: string;
  }) => Promise<void>;
} {
  return {
    enabled: Boolean(functionName),
    invoke: async (payload) => {
      if (!functionName) return;
      await new LambdaClient({}).send(
        new InvokeCommand({
          FunctionName: functionName,
          Payload: Buffer.from(JSON.stringify({ action: 'hold_invoice', ...payload })),
        }),
      );
    },
  };
}
