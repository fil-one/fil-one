// Everything the preview hash covers.
//
// The dashboard's own hash is the fourteen terms. This one also covers the
// extras, the anchor and charges, the billing-row snapshot, the card, tax,
// the email change, open invoices, and how the old subscription will close.
// Leaving storageUsed off is deliberate: it moves on its own and is not a
// reason to refuse a conversion that was just previewed.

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
}): CloseOutPlan {
  const oldId = input.seenSubscriptionId;
  if (!oldId || (input.mode === 'adopt' && oldId === input.targetSubscriptionId)) {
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
