// Turns one invoke payload into the conversion action it names. The handler
// builds the Stripe and Dynamo dependencies; this file only checks the
// payload shape and calls the action.

import {
  applyContractConversion,
  closeContractConversion,
  handoffContractConversion,
  holdContractInvoice,
  releaseFirstInvoice,
  type ApplySuccess,
  type ConversionFailure,
} from './contract-conversion-apply.ts';
import { statusContractConversion, type StatusSuccess } from './contract-conversion-status.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { previewContractConversion, type PreviewSuccess } from './contract-conversion-preview.ts';
import { reconcileEmailSend } from './contract-conversion-release-send.ts';
import { resolveContractConversion } from './contract-conversion-resolve.ts';
import { ContractConversionRefused } from './contract-conversion-terms.ts';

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
  'firstPeriod',
  'termYears',
  'signingDate',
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
const RELEASE_FIELDS = new Set([
  'action',
  'orgId',
  'backendConversionId',
  'actor',
  'review',
  'invoiceId',
  'reviewedAmountCents',
  'reviewedDigest',
]);
const HOLD_FIELDS = new Set(['action', 'orgId', 'backendConversionId', 'invoiceId']);
const RECONCILE_FIELDS = new Set([
  'action',
  'orgId',
  'backendConversionId',
  'actor',
  'disposition',
  'evidence',
]);
const RESOLVE_FIELDS = new Set([
  'action',
  'orgId',
  'backendConversionId',
  'actor',
  'disposition',
  'liveSubscriptionId',
  'liveBillingMode',
  'liveStatus',
]);
const ACTOR_KEYS = new Set(['id', 'email']);

export type ConversionOutcome =
  | PreviewSuccess
  | ApplySuccess
  | StatusSuccess
  | ConversionFailure
  | { ok: true; action: 'reconcile_send'; emailSendState: 'confirmed' | 'prepared' }
  | { ok: true };

export async function dispatchContractConversion(
  event: unknown,
  deps: ContractConversionDeps,
): Promise<ConversionOutcome> {
  if (!isRecord(event) || typeof event.action !== 'string') {
    refuse(
      'action must be preview, apply, status, release, close, handoff, resolve, reconcile_send, or hold_invoice.',
    );
  }
  if (event.action === 'preview') return previewContractConversion(previewInput(event), deps);
  if (event.action === 'apply') return applyContractConversion(applyInput(event), deps);
  if (event.action === 'status')
    return statusContractConversion(idInput(event, STATUS_FIELDS), deps);
  if (event.action === 'release') return releaseFirstInvoice(releaseInput(event), deps);
  if (event.action === 'close') return closeContractConversion(actorInput(event), deps);
  if (event.action === 'handoff') return handoffContractConversion(actorInput(event), deps);
  if (event.action === 'resolve') return resolveContractConversion(resolveInput(event), deps);
  if (event.action === 'reconcile_send') return reconcileEmailSend(reconcileInput(event), deps);
  if (event.action === 'hold_invoice') return holdContractInvoice(holdInput(event), deps);
  refuse(
    'action must be preview, apply, status, release, close, handoff, resolve, reconcile_send, or hold_invoice.',
  );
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
    ...(event.firstPeriod === undefined ? {} : { firstPeriod: event.firstPeriod }),
    ...(event.termYears === undefined ? {} : { termYears: event.termYears }),
    ...(event.signingDate === undefined ? {} : { signingDate: event.signingDate }),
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

function releaseInput(event: Record<string, unknown>): {
  orgId: string;
  backendConversionId: string;
  actor: { id: string; email?: string };
  review?: 'release' | 'reject';
  invoiceId?: string;
  reviewedAmountCents?: string;
  reviewedDigest?: string;
} {
  rejectUnknown(event, RELEASE_FIELDS);
  const review = reviewChoice(event.review);
  return {
    ...idInput(event, RELEASE_FIELDS),
    actor: requireActor(event.actor, 'actor'),
    ...presentReview({ review, ...reviewedInvoice(event, review) }),
  };
}

function reviewChoice(value: unknown): 'release' | 'reject' | undefined {
  if (value === undefined) return undefined;
  if (value === 'release' || value === 'reject') return value;
  refuse('review must be release or reject.');
}

function reviewedInvoice(
  event: Record<string, unknown>,
  review: 'release' | 'reject' | undefined,
): { invoiceId?: string; reviewedAmountCents?: string; reviewedDigest?: string } {
  const invoiceId = optionalString(event.invoiceId, 'invoiceId');
  const reviewedAmountCents = optionalString(event.reviewedAmountCents, 'reviewedAmountCents');
  const reviewedDigest = optionalString(event.reviewedDigest, 'reviewedDigest');
  if (review && (!invoiceId || !reviewedAmountCents)) {
    refuse('A review needs the invoice id and the reviewed amount.');
  }
  if (review && !reviewedDigest) {
    refuse('A review needs the digest of the invoice that was reviewed.');
  }
  if (reviewedAmountCents !== undefined && !/^(?:0|[1-9]\d*)$/.test(reviewedAmountCents)) {
    refuse('reviewedAmountCents must be an integer string.');
  }
  return { invoiceId, reviewedAmountCents, reviewedDigest };
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, name);
}

function presentReview(fields: {
  review?: 'release' | 'reject';
  invoiceId?: string;
  reviewedAmountCents?: string;
  reviewedDigest?: string;
}): {
  review?: 'release' | 'reject';
  invoiceId?: string;
  reviewedAmountCents?: string;
  reviewedDigest?: string;
} {
  const present: {
    review?: 'release' | 'reject';
    invoiceId?: string;
    reviewedAmountCents?: string;
    reviewedDigest?: string;
  } = {};
  if (fields.review) present.review = fields.review;
  if (fields.invoiceId) present.invoiceId = fields.invoiceId;
  if (fields.reviewedAmountCents) present.reviewedAmountCents = fields.reviewedAmountCents;
  if (fields.reviewedDigest) present.reviewedDigest = fields.reviewedDigest;
  return present;
}

function resolveInput(event: Record<string, unknown>): {
  orgId: string;
  backendConversionId: string;
  actor: { id: string; email?: string };
  disposition: 'abandon' | 'supersede';
  liveSubscriptionId: string | null;
  liveBillingMode: string | null;
  liveStatus: string | null;
} {
  rejectUnknown(event, RESOLVE_FIELDS);
  const disposition = event.disposition;
  if (disposition !== 'abandon' && disposition !== 'supersede') {
    refuse('disposition must be abandon or supersede.');
  }
  return {
    orgId: requireString(event.orgId, 'orgId'),
    backendConversionId: requireString(event.backendConversionId, 'backendConversionId'),
    actor: requireActor(event.actor, 'actor'),
    disposition: disposition === 'abandon' ? 'abandon' : 'supersede',
    liveSubscriptionId: nullableId(event.liveSubscriptionId, 'liveSubscriptionId'),
    liveBillingMode: nullableId(event.liveBillingMode, 'liveBillingMode'),
    liveStatus: nullableId(event.liveStatus, 'liveStatus'),
  };
}

function nullableId(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') refuse(`${field} must be a string or null.`);
  return value;
}

function reconcileInput(event: Record<string, unknown>): {
  orgId: string;
  backendConversionId: string;
  actor: { id: string; email?: string };
  disposition: 'confirmed' | 'retry';
  evidence: string;
} {
  rejectUnknown(event, RECONCILE_FIELDS);
  if (event.disposition !== 'confirmed' && event.disposition !== 'retry') {
    refuse('disposition must be confirmed or retry.');
  }
  return {
    ...idInput(event, RECONCILE_FIELDS),
    actor: requireActor(event.actor, 'actor'),
    disposition: event.disposition,
    evidence: requireString(event.evidence, 'evidence'),
  };
}

function holdInput(event: Record<string, unknown>) {
  rejectUnknown(event, HOLD_FIELDS);
  return {
    ...idInput(event, HOLD_FIELDS),
    invoiceId: requireString(event.invoiceId, 'invoiceId'),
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

function refuse(message: string): never {
  throw new ContractConversionRefused('invalid_input', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
