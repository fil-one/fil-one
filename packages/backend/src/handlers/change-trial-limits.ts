// Invoke-only entry point for the Customer Usage Dashboard. There is no
// function URL and no API Gateway route; the event is the JSON payload of
// `lambda:InvokeFunction`.

import type Stripe from 'stripe';

import { getDynamoClient } from '../lib/ddb-client.ts';
import {
  extendTrial,
  TrialChangeRefused,
  type ExtendTrialDeps,
  type ExtendTrialOutcome,
  type ExtendTrialRequest,
  type TrialChangeActor,
  type TrialStripe,
} from '../lib/extend-trial.ts';
import { getTrialChangeStripeClient } from '../lib/stripe-client.ts';

const EVENT_FIELDS = new Set(['action', 'accountId', 'changes', 'actor', 'reason']);
const CHANGE_FIELDS = new Set(['trialEnd', 'storageCapBytes', 'egressCapBytes']);

/**
 * `{ action, accountId, changes, actor, reason }` in.
 * `{ ok: true, before, after, applied }` or `{ ok: false, code, message }` out.
 *
 * `preview` is a dry run. `apply` writes. `changes.trialEnd` is the user-facing
 * trial end. Cap fields are stored as `trialStorageLimitBytes` and
 * `trialEgressLimitBytes`; `null` clears an override. The audit's request id
 * is this invocation's id, not a field of the event.
 */
export async function handler(
  event: unknown,
  context: { awsRequestId?: string },
): Promise<ExtendTrialOutcome> {
  try {
    return await extendTrial(requestFromEvent(event, context.awsRequestId), dependencies());
  } catch (err) {
    if (err instanceof TrialChangeRefused) {
      return { ok: false, code: err.code, message: err.message };
    }
    throw err;
  }
}

function dependencies(): ExtendTrialDeps {
  return {
    stripe: adaptStripe(getTrialChangeStripeClient()),
    dynamo: getDynamoClient(),
    billingTableName: requiredEnv('BILLING_TABLE_NAME'),
    userInfoTableName: requiredEnv('USER_INFO_TABLE_NAME'),
  };
}

function requestFromEvent(event: unknown, requestId: string | undefined): ExtendTrialRequest {
  if (!isRecord(event)) refuse('The input must be an object.');
  const unknown = Object.keys(event).filter((key) => !EVENT_FIELDS.has(key));
  if (unknown.length > 0) refuse(`Unknown field: ${unknown.join(', ')}.`);
  if (event.action !== 'preview' && event.action !== 'apply') {
    refuse('action must be preview or apply.');
  }
  if (!isRecord(event.changes)) refuse('changes must be an object.');
  const unknownChange = Object.keys(event.changes).filter((key) => !CHANGE_FIELDS.has(key));
  if (unknownChange.length > 0) refuse(`Unknown change: ${unknownChange.join(', ')}.`);
  const id = requestId?.trim() ?? '';
  if (!id) refuse('A request id is required.');
  return {
    accountId: requireString(event.accountId, 'accountId'),
    reason: requireString(event.reason, 'reason'),
    actor: requireActor(event.actor),
    requestId: id,
    dryRun: event.action === 'preview',
    ...trialEndChange(event.changes),
    ...capChanges(event.changes),
  };
}

function trialEndChange(changes: Record<string, unknown>): { newTrialEnd?: string } {
  if (!Object.hasOwn(changes, 'trialEnd')) return {};
  if (typeof changes.trialEnd !== 'string') refuse('changes.trialEnd must be a string.');
  return { newTrialEnd: changes.trialEnd };
}

function capChanges(
  changes: Record<string, unknown>,
): Pick<ExtendTrialRequest, 'storageCapBytes' | 'egressCapBytes'> {
  return {
    ...optionalCap(changes, 'storageCapBytes'),
    ...optionalCap(changes, 'egressCapBytes'),
  };
}

function optionalCap(
  changes: Record<string, unknown>,
  field: 'storageCapBytes' | 'egressCapBytes',
): Partial<Pick<ExtendTrialRequest, 'storageCapBytes' | 'egressCapBytes'>> {
  if (!Object.hasOwn(changes, field)) return {};
  const value = changes[field];
  if (value === null) return { [field]: null };
  if (typeof value !== 'number') refuse(`changes.${field} must be a number or null.`);
  return { [field]: value };
}

function requireActor(value: unknown): TrialChangeActor {
  if (!isRecord(value) || typeof value.id !== 'string') {
    refuse('actor must be an object with an id.');
  }
  if (value.email !== undefined && typeof value.email !== 'string') {
    refuse('actor.email must be a string.');
  }
  return {
    id: value.id,
    ...(typeof value.email === 'string' ? { email: value.email } : {}),
  };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') refuse(`${field} must be a string.`);
  return value;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

function adaptStripe(stripe: Stripe): TrialStripe {
  return {
    subscriptions: {
      retrieve: (id) => stripe.subscriptions.retrieve(id),
      update: (id, params, options) => stripe.subscriptions.update(id, params, options),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(message: string): never {
  throw new TrialChangeRefused('invalid_input', message);
}
