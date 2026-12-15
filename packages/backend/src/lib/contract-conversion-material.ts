// Everything the preview hash covers.
//
// The dashboard's own hash is the fourteen terms. This one also covers the
// extras, the anchor and charges, the billing-row snapshot, the card, tax,
// the email change, open invoices, and how the old subscription will close.
// Leaving storageUsed off is deliberate: it moves on its own and is not a
// reason to refuse a conversion that was just previewed.

import { BillingMode } from '@filone/shared';

import { canonicalJson } from './contract-conversion-charges.ts';
import type { ContractCharges } from './contract-conversion-charges.ts';
import type {
  CanonicalContractTerms,
  ContractConversionExtras,
} from './contract-conversion-terms.ts';

export interface ContractSnapshot {
  storedStripeCustomerId: string;
  /** Null when the attribute was absent. A blank string is present. */
  subscriptionStatus: string | null;
  seenSubscriptionId: string | null;
  billingMode: string | null;
  stripeStatus: string | null;
  customerEmail: string | null;
  automaticTaxEnabled: boolean;
  defaultPaymentMethodId: string | null;
  openInvoices: SnapshotInvoice[];
}

export interface SnapshotInvoice {
  id: string;
  amount: number;
  currency: string;
  status: 'open' | 'draft';
  dueDate: string | null;
}

export interface CloseOutPlan {
  action: 'none' | 'cancel_trial' | 'final_usage_bill';
  subscriptionId: string | null;
  collection: 'card' | 'email' | null;
}

export interface CustomerChanges {
  email: { from: string | null; to: string } | null;
  automaticTax: { from: true; to: false } | null;
  taxId: { type: string; value: string } | null;
}

/** The object that is hashed. Every field is present so a missing one cannot hide. */
export interface PreviewMaterial {
  orgId: string;
  mode: 'create' | 'adopt';
  terms: CanonicalContractTerms;
  extras: ContractConversionExtras;
  anchorAt: string;
  signingDate: string;
  stubDays: number;
  daysInMonth: number;
  charges: ContractCharges;
  snapshot: ContractSnapshot;
  customerChanges: CustomerChanges;
  card: {
    onFile: boolean;
    defaultPaymentMethodId: string | null;
    held: boolean;
    setupUrl: null;
  };
  closeOut: CloseOutPlan;
  prices: { feeLookupKey: string; overageLookupKey: string };
  /**
   * What the approved preview does to invoices.
   *
   * Open invoices stay open. The first contract invoice is a draft until
   * release. A final usage bill is the only close-out that asks Stripe for
   * an invoice.
   */
  invoiceEffects: {
    openInvoiceIdsLeftOpen: string[];
    closeOutCreatesInvoice: boolean;
    firstInvoiceHeldAsDraft: true;
  };
}

export function sameSnapshot(left: ContractSnapshot, right: ContractSnapshot): boolean {
  return canonicalJson(normalizeSnapshot(left)) === canonicalJson(normalizeSnapshot(right));
}

/**
 * The card on file is allowed to appear after a held preview.
 *
 * Apply checks that card on its own, against the live customer. A card added
 * for the hold is not drift. Every other snapshot field still refuses.
 */
export function sameSnapshotIgnoringCard(left: ContractSnapshot, right: ContractSnapshot): boolean {
  return sameSnapshot(
    { ...left, defaultPaymentMethodId: null },
    { ...right, defaultPaymentMethodId: null },
  );
}

/**
 * The billing snapshot a retry should still see.
 *
 * Steps that already ran changed the row on purpose. A later write compares
 * against that expected row, not against the preview's original copy, and
 * not against a row that drifted further. The card is ignored: a saved card
 * is checked on its own.
 */
export function snapshotExpectedNow(
  material: PreviewMaterial,
  completedSteps: readonly string[],
  stripeSubscriptionId: string | undefined,
  loaded: ContractSnapshot,
): ContractSnapshot {
  const committed = completedSteps.includes('commit_contract_row');
  const manual =
    committed ||
    completedSteps.includes('manual_row') ||
    material.snapshot.subscriptionStatus === 'manual';
  const emailChanged =
    completedSteps.includes('customer_updates') && material.customerChanges.email;
  return {
    ...material.snapshot,
    subscriptionStatus: manual ? 'manual' : material.snapshot.subscriptionStatus,
    ...(committed && stripeSubscriptionId
      ? {
          billingMode: BillingMode.Contract,
          seenSubscriptionId: stripeSubscriptionId,
          stripeStatus: loaded.stripeStatus,
          openInvoices: loaded.openInvoices,
          automaticTaxEnabled: loaded.automaticTaxEnabled,
        }
      : {}),
    ...(emailChanged
      ? { customerEmail: material.customerChanges.email?.to ?? loaded.customerEmail }
      : {}),
  };
}

function normalizeSnapshot(snapshot: ContractSnapshot): ContractSnapshot {
  return {
    ...snapshot,
    openInvoices: [...snapshot.openInvoices].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function customerChangesFor(input: {
  billingEmail: string | null;
  customerEmail: string | null;
  automaticTaxEnabled: boolean;
  taxId: { type: string; value: string } | null;
}): CustomerChanges {
  const email =
    input.billingEmail !== null &&
    input.billingEmail.toLowerCase() !== (input.customerEmail ?? '').toLowerCase()
      ? { from: input.customerEmail, to: input.billingEmail }
      : null;
  return {
    email,
    automaticTax: input.automaticTaxEnabled ? { from: true, to: false } : null,
    taxId: input.taxId,
  };
}

export function closeOutFor(input: {
  mode: 'create' | 'adopt';
  targetSubscriptionId: string | null;
  seenSubscriptionId: string | null;
  stripeStatus: string | null;
  cardOnFile: boolean;
  billingMode?: string | null;
}): CloseOutPlan {
  const oldId = input.seenSubscriptionId;
  const ended = input.stripeStatus === 'canceled' || input.stripeStatus === 'incomplete_expired';
  if (
    !oldId ||
    ended ||
    input.billingMode === BillingMode.Contract ||
    (input.mode === 'adopt' && oldId === input.targetSubscriptionId)
  ) {
    return { action: 'none', subscriptionId: null, collection: null };
  }
  if (input.stripeStatus === 'trialing') {
    return { action: 'cancel_trial', subscriptionId: oldId, collection: null };
  }
  return {
    action: 'final_usage_bill',
    subscriptionId: oldId,
    collection: input.cardOnFile ? 'card' : 'email',
  };
}
