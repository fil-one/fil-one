// Reads one conversion. A draft that is still waiting is reported here.
// The daily reminder that it is waiting is not built.

import { cardSetupLink } from './contract-card-setup-token.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { HoldReadBack } from './contract-conversion-hold-snapshot.ts';
import {
  conversionStore,
  type ConversionRecord,
  type StoredInvoice,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface StatusSuccess {
  ok: true;
  action: 'status';
  state: ConversionRecord['state'];
  attempt: number;
  completedSteps: string[];
  lastFailedStep: string | null;
  anythingWritten: boolean;
  safeToClose: boolean;
  outcomeUncertain: boolean;
  stripeSubscriptionId: string | null;
  heldForCard: boolean;
  cardReady: boolean;
  cardSetupUrl: string | null;
  firstInvoice: StoredInvoice | null;
  invoiceMismatch: ConversionRecord['invoiceMismatch'] | null;
  /** The digest of a pending review. Release and reject send it back. */
  pendingReviewDigest: string | null;
  invoiceHeld: boolean;
  awaitingCycle: boolean;
  holdSnapshot: {
    invoiceId: string;
    status: string | null;
    autoAdvance: boolean;
    amountCents: string;
    readAt: string | null;
  } | null;
  /** A later read that did not replace the confirmed snapshot. */
  changedHold: {
    invoiceId: string;
    amountCents: string;
    snapshotDigest: string | null;
    readAt: string | null;
  } | null;
  firstPeriod: 'stub' | 'comp';
  firstInvoiceKind: 'stub' | 'full_period';
  termYears: 1 | 2 | 3;
  termEndAt: string;
  renewalNoticeAt: string;
  /** Set only when state is closed. A failed row stays open until then. */
  disposition: 'nothing_applied' | 'cleaned_up' | null;
  emailSendState: ConversionRecord['emailSendState'] | null;
  emailSendPreparedAt: string | null;
  emailSendUncertainAt: string | null;
  emailSendConfirmedAt: string | null;
}

export async function statusContractConversion(
  input: { orgId: string; backendConversionId: string },
  deps: ContractConversionDeps,
): Promise<StatusSuccess> {
  const record = await requireRecord(input.orgId, input.backendConversionId, deps);
  return {
    ok: true,
    action: 'status',
    state: record.state,
    attempt: record.attempt,
    completedSteps: record.completedSteps,
    lastFailedStep: record.lastFailedStep ?? null,
    anythingWritten: record.anythingWritten,
    safeToClose: record.safeToClose,
    outcomeUncertain: record.outcomeUncertain,
    stripeSubscriptionId: record.stripeSubscriptionId ?? null,
    heldForCard: record.material.card.held && !record.cardPaymentMethodId,
    cardReady: Boolean(record.cardPaymentMethodId),
    cardSetupUrl: cardSetupLink({
      secret: usableSecret(deps.cardSetupTokenSecret),
      baseUrl: deps.cardSetupBaseUrl,
      enabled: deps.cardConversionEnabled,
      record,
      now: deps.now,
    }),
    firstInvoice: record.firstInvoice ?? null,
    invoiceMismatch: record.invoiceMismatch ?? null,
    pendingReviewDigest:
      record.invoiceMismatch?.review === 'pending'
        ? (record.invoiceMismatch.snapshotDigest ?? null)
        : null,
    invoiceHeld: record.invoiceHeld === true,
    awaitingCycle: record.awaitingCycle === true,
    holdSnapshot: holdSummary(record.holdSnapshot),
    changedHold: changedHoldSummary(record.changedHoldObservation),
    firstPeriod: record.material.extras.firstPeriod,
    firstInvoiceKind: record.material.charges.firstInvoiceKind,
    termYears: record.material.charges.termYears,
    termEndAt: record.material.charges.termEndAt,
    renewalNoticeAt: record.material.charges.renewalNoticeAt,
    disposition: closedDisposition(record),
    emailSendState: record.emailSendState ?? null,
    emailSendPreparedAt: record.emailSendPreparedAt ?? null,
    emailSendUncertainAt: record.emailSendUncertainAt ?? null,
    emailSendConfirmedAt: record.emailSendConfirmedAt ?? null,
  };
}

function changedHoldSummary(
  observation: ConversionRecord['changedHoldObservation'],
): StatusSuccess['changedHold'] {
  if (!observation) return null;
  return {
    invoiceId: observation.invoice.id,
    amountCents: observation.invoice.amountCents,
    snapshotDigest: observation.holdSnapshot.snapshotDigest ?? null,
    readAt: observation.holdSnapshot.readAt ?? null,
  };
}

function holdSummary(snapshot: HoldReadBack | undefined): StatusSuccess['holdSnapshot'] {
  if (!snapshot) return null;
  return {
    invoiceId: snapshot.invoiceId,
    status: snapshot.status,
    autoAdvance: snapshot.autoAdvance,
    amountCents: snapshot.amountCents,
    readAt: snapshot.readAt ?? null,
  };
}

function closedDisposition(record: ConversionRecord): 'nothing_applied' | 'cleaned_up' | null {
  if (record.state !== 'closed') return null;
  return record.closeDisposition ?? (record.anythingWritten ? 'cleaned_up' : 'nothing_applied');
}

function usableSecret(secret: string | undefined): string | undefined {
  const trimmed = secret?.trim();
  if (!trimmed || trimmed === 'unset') return undefined;
  return trimmed;
}

async function requireRecord(
  orgId: string,
  conversionId: string,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  const record = await conversionStore(deps.dynamo, deps.billingTableName).get(orgId, conversionId);
  if (!record || record.orgId !== orgId) {
    refuseConversion('conversion_not_found', 'No conversion was stored for that id.');
  }
  return record;
}
