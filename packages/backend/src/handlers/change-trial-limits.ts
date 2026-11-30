// Invoke-only entry point for the Customer Usage Dashboard. There is no
// function URL and no API Gateway route; the event is the JSON payload of
// `lambda:InvokeFunction`.

import type Stripe from 'stripe';
import { Resource } from 'sst';

import { getDynamoClient } from '../lib/ddb-client.ts';
import {
  extendTrial,
  TrialChangeRefused,
  type ExtendTrialRequest,
  type ExtendTrialResult,
  type TrialChangeActor,
  type TrialStripe,
} from '../lib/extend-trial.ts';
import { getStripeClient } from '../lib/stripe-client.ts';

const CHANGE_FIELDS = new Set(['trialEnd', 'storageCapBytes', 'egressCapBytes']);

/**
 * `{ action, accountId, changes, actor, reason }` in, `{ before, after, applied }` out.
 *
 * `preview` is a dry run. `apply` writes. `changes.trialEnd` is the user-facing
 * trial end. Cap fields are stored as `trialStorageLimitBytes` and
 * `trialEgressLimitBytes`.
 */
export async function handler(event: unknown): Promise<ExtendTrialResult> {
  return extendTrial(requestFromEvent(event), {
    stripe: adaptStripe(getStripeClient()),
    dynamo: getDynamoClient(),
    billingTableName: Resource.BillingTable.name,
    userInfoTableName: Resource.UserInfoTable.name,
  });
}

function requestFromEvent(event: unknown): ExtendTrialRequest {
  if (!isRecord(event)) refuse('The input must be an object.');
  if (event.action !== 'preview' && event.action !== 'apply') {
    refuse('action must be preview or apply.');
  }
  if (!isRecord(event.changes)) refuse('changes must be an object.');
  const unknown = Object.keys(event.changes).filter((key) => !CHANGE_FIELDS.has(key));
  if (unknown.length > 0) refuse(`Unknown change: ${unknown.join(', ')}.`);
  return {
    accountId: requireString(event.accountId, 'accountId'),
    reason: requireString(event.reason, 'reason'),
    actor: requireActor(event.actor),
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
  if (typeof changes[field] !== 'number') refuse(`changes.${field} must be a number.`);
  return { [field]: changes[field] };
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
