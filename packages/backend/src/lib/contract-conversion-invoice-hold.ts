// invoice.created for a subscription this conversion created.
//
// The Stripe worker reads the subscription with the app key, which is allowed,
// and invokes this function to do the write. The write stays behind the apply
// switch. A later invoice is left alone once the first one is recorded.

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type Stripe from 'stripe';

import { alertContractBillingIssue, ContractBillingAlertKind } from './contract-billing-alert.ts';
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
    }) => Promise<{ alert?: string } | void>;
  },
): Promise<
  { alert: string; orgId: string; invoiceId: string; subscriptionId: string } | undefined
> {
  if (!deps.enabled) return undefined;
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId || !invoice.id) return undefined;
  const subscription = await deps.retrieveSubscription(subscriptionId);
  const conversionId = subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY];
  const orgId = subscription.metadata?.orgId;
  if (!conversionId || !orgId) return undefined;
  const outcome = await deps.invoke({
    orgId,
    backendConversionId: conversionId,
    invoiceId: invoice.id,
  });
  if (!outcome?.alert) return undefined;
  return { alert: outcome.alert, orgId, invoiceId: invoice.id, subscriptionId };
}

export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const parent = invoice.parent?.subscription_details?.subscription;
  const legacy = (invoice as { subscription?: string | { id: string } | null }).subscription;
  return idOf(parent) ?? idOf(legacy);
}

/**
 * Why a hold invoke did not hold the invoice.
 *
 * A Lambda error, a timeout, or `{ ok: false }` fails the webhook event so SQS
 * retries it. An incomplete body with no error is reported as an alert instead,
 * because a retry cannot tell whether the hold already happened.
 */
export function holdInvokeFailure(
  functionError: string | undefined,
  payload: Uint8Array | undefined,
): string | undefined {
  if (functionError) return functionError;
  if (!payload || payload.length === 0) return 'hold_invoice returned no body';
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    return 'hold_invoice returned an unreadable body';
  }
  if (typeof body === 'object' && body !== null && 'ok' in body && body.ok === false) {
    const code =
      'code' in body && typeof body.code === 'string' ? body.code : 'hold_invoice refused';
    return code;
  }
  return undefined;
}

export function holdInvokeAlert(payload: Uint8Array | undefined): string | undefined {
  if (!payload || payload.length === 0) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    return undefined;
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    'ok' in body &&
    body.ok === true &&
    'alert' in body &&
    typeof body.alert === 'string' &&
    body.alert
  ) {
    return body.alert;
  }
  return undefined;
}

function completeHold(payload: Uint8Array | undefined, requestedInvoiceId: string): boolean {
  if (!payload || payload.length === 0) return false;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    return false;
  }
  return (
    typeof body === 'object' &&
    body !== null &&
    'ok' in body &&
    body.ok === true &&
    'action' in body &&
    body.action === 'hold_invoice' &&
    'invoiceId' in body &&
    typeof body.invoiceId === 'string' &&
    (body.invoiceId === requestedInvoiceId ||
      ('eventInvoiceId' in body && body.eventInvoiceId === requestedInvoiceId)) &&
    'held' in body &&
    typeof body.held === 'boolean'
  );
}

function invokeError(detail: string, payload: Uint8Array | undefined, requestedId: string): Error {
  if (laterInvoicePayload(payload, requestedId)) return new Error('hold_invoke_failed');
  if (detail === 'timeout') return new Error('hold_invoice failed: timeout');
  return new Error(`hold_invoice failed: ${detail}`);
}

function laterInvoicePayload(payload: Uint8Array | undefined, requestedId: string): boolean {
  if (!payload || payload.length === 0) return false;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    return false;
  }
  if (typeof body !== 'object' || body === null) return false;
  if ('laterInvoice' in body && body.laterInvoice === true) return true;
  return (
    'invoiceId' in body && typeof body.invoiceId === 'string' && body.invoiceId !== requestedId
  );
}

function isTimeoutPayload(payload: Uint8Array | undefined): boolean {
  if (!payload || payload.length === 0) return false;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString('utf8'));
  } catch {
    return false;
  }
  if (typeof body !== 'object' || body === null) return false;
  const type = 'errorType' in body && typeof body.errorType === 'string' ? body.errorType : '';
  const message =
    'errorMessage' in body && typeof body.errorMessage === 'string' ? body.errorMessage : '';
  return type.includes('Timedout') || type.includes('Timeout') || /timed out/iu.test(message);
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string')
    return value.id;
  return undefined;
}

/**
 * The worker's own deadline is 60 seconds. The invoke stops before that, so a
 * timeout still leaves time to alert and fail the delivery.
 */
const WORKER_DEADLINE_MS = 60_000;
const HOLD_INVOKE_HEADROOM_MS = 15_000;

/** Time left for the hold invoke. The worker's own deadline is 60 seconds. */
export function holdInvokeBudgetMs(remainingMs?: number): number {
  const remaining = remainingMs ?? WORKER_DEADLINE_MS;
  const budget = remaining - HOLD_INVOKE_HEADROOM_MS;
  if (budget < 1_000) throw new Error('hold_invoice failed: timeout');
  return budget;
}

export async function holdCreatedInvoice(
  invoice: Stripe.Invoice,
  deps: {
    functionName: string | undefined;
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    remainingMs?: number;
  },
): Promise<void> {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId || !invoice.id) return;
  const subscription = await deps.retrieveSubscription(subscriptionId);
  const conversionId = subscription.metadata?.[CONTRACT_CONVERSION_METADATA_KEY];
  const orgId = subscription.metadata?.orgId;
  if (!conversionId || !orgId) return;
  const hold = conversionHoldInvoker(deps.functionName, deps.remainingMs);
  let outcome: { alert?: string } | void;
  try {
    outcome = await hold.invoke({
      orgId,
      backendConversionId: conversionId,
      invoiceId: invoice.id,
    });
  } catch (error) {
    await alertFailedHold({
      orgId,
      subscriptionId,
      invoiceId: invoice.id,
      reason: failedHoldReason(error),
    });
    throw error;
  }
  if (!outcome?.alert) return;
  await alertContractBillingIssue({
    kind: ContractBillingAlertKind.FirstInvoiceMismatch,
    eventType: 'invoice.created',
    orgId,
    subscriptionId,
    invoiceId: invoice.id,
    reason: outcome.alert,
  });
}

function failedHoldReason(error: unknown): string {
  if (error instanceof Error && error.message === 'hold_invoke_failed') return 'hold_invoke_failed';
  return 'first_invoice_not_held';
}

async function alertFailedHold(held: {
  orgId: string;
  subscriptionId: string;
  invoiceId: string;
  reason: string;
}): Promise<void> {
  try {
    await alertContractBillingIssue({
      kind: ContractBillingAlertKind.FirstInvoiceMismatch,
      eventType: 'invoice.created',
      orgId: held.orgId,
      subscriptionId: held.subscriptionId,
      invoiceId: held.invoiceId,
      reason: held.reason,
    });
  } catch {
    // The original hold error is the one the worker rethrows.
  }
}

export function conversionHoldInvoker(
  functionName: string | undefined,
  remainingMs?: number,
): {
  enabled: boolean;
  invoke: (payload: {
    orgId: string;
    backendConversionId: string;
    invoiceId: string;
  }) => Promise<{ alert?: string } | void>;
} {
  return {
    enabled: Boolean(functionName),
    invoke: async (payload) => {
      if (!functionName) throw new Error('hold_invoice failed: unconfigured');
      const budget = holdInvokeBudgetMs(remainingMs);
      const response = await new LambdaClient({}).send(
        new InvokeCommand({
          FunctionName: functionName,
          Payload: Buffer.from(JSON.stringify({ action: 'hold_invoice', ...payload })),
        }),
        { abortSignal: AbortSignal.timeout(budget) },
      );
      if (response.FunctionError) {
        throw invokeError(response.FunctionError, response.Payload, payload.invoiceId);
      }
      if (isTimeoutPayload(response.Payload)) {
        throw invokeError('timeout', response.Payload, payload.invoiceId);
      }
      const complete = completeHold(response.Payload, payload.invoiceId);
      const failure = holdInvokeFailure(undefined, response.Payload);
      if (failure) throw invokeError(failure, response.Payload, payload.invoiceId);
      if (!complete) return { alert: 'hold_incomplete' };
      const alert = holdInvokeAlert(response.Payload);
      if (alert) return { alert };
      return {};
    },
  };
}
