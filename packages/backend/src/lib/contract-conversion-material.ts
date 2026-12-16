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

/** Automatic tax on one subscription. Stored and adopt-target views stay separate. */
export interface TaxView {
  subscriptionId: string | null;
  automaticTaxEnabled: boolean;
  status: string | null;
  cancelAt: string | null;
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
  /** The billing row's subscription, and the adopt target when there is one. */
  tax: { stored: TaxView; target: TaxView | null };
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
 * This is the target: the billing row and the subscription it points at.
 * The old plan is `expectedOldPlan`, not these fields. Steps that already
 * ran changed the row on purpose. The card is ignored and checked on its own.
 * After commit, tax is the target subscription's tax, not the old plan's.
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
  const taxOff = targetTaxOff(material, completedSteps, committed);
  return {
    ...material.snapshot,
    subscriptionStatus: manual ? 'manual' : material.snapshot.subscriptionStatus,
    ...(committed && stripeSubscriptionId
      ? {
          billingMode: BillingMode.Contract,
          seenSubscriptionId: stripeSubscriptionId,
          stripeStatus: loaded.stripeStatus,
          openInvoices: loaded.openInvoices,
          automaticTaxEnabled: taxOff
            ? false
            : (material.tax.target?.automaticTaxEnabled ?? material.snapshot.automaticTaxEnabled),
        }
      : {}),
    ...(emailChanged
      ? { customerEmail: material.customerChanges.email?.to ?? loaded.customerEmail }
      : {}),
  };
}

function targetTaxOff(
  material: PreviewMaterial,
  completedSteps: readonly string[],
  committed: boolean,
): boolean {
  if (!committed) return false;
  if (material.mode === 'create') return true;
  return (
    completedSteps.includes('customer_updates') && material.customerChanges.automaticTax !== null
  );
}

/**
 * Snapshots a retry may see when a checkpoint was lost.
 *
 * The recorded steps describe the before state. The after state of a manual
 * row, a contract row, or this conversion's own customer update is also
 * expected. A change that is none of those is still drift.
 */
export function driftCandidates(input: {
  material: PreviewMaterial;
  completedSteps: readonly string[];
  stripeSubscriptionId: string | undefined;
  loaded: ContractSnapshot;
  recovering: boolean;
}): ContractSnapshot[] {
  const expected = snapshotExpectedNow(
    input.material,
    input.completedSteps,
    input.stripeSubscriptionId,
    input.loaded,
  );
  if (!input.recovering) return [expected];
  return [
    expected,
    ...manualCandidate(input, expected),
    ...commitCandidate(input),
    ...customerCandidates(input, expected),
  ];
}

function manualCandidate(
  input: { material: PreviewMaterial; completedSteps: readonly string[] },
  expected: ContractSnapshot,
): ContractSnapshot[] {
  if (input.material.mode !== 'create' || input.completedSteps.includes('manual_row')) return [];
  return [{ ...expected, subscriptionStatus: 'manual' }];
}

function commitCandidate(input: {
  material: PreviewMaterial;
  completedSteps: readonly string[];
  stripeSubscriptionId: string | undefined;
  loaded: ContractSnapshot;
}): ContractSnapshot[] {
  if (input.completedSteps.includes('commit_contract_row') || !input.stripeSubscriptionId)
    return [];
  return [
    snapshotExpectedNow(
      input.material,
      [...input.completedSteps, 'manual_row', 'commit_contract_row'],
      input.stripeSubscriptionId,
      input.loaded,
    ),
  ];
}

function customerCandidates(
  input: { material: PreviewMaterial; completedSteps: readonly string[] },
  expected: ContractSnapshot,
): ContractSnapshot[] {
  if (input.completedSteps.includes('customer_updates')) return [];
  const email = input.material.customerChanges.email;
  const tax = input.material.customerChanges.automaticTax;
  const withEmail = email ? [{ ...expected, customerEmail: email.to }] : [];
  const withTax = tax ? [{ ...expected, automaticTaxEnabled: false as const }] : [];
  const withBoth =
    email && tax
      ? [{ ...expected, customerEmail: email.to, automaticTaxEnabled: false as const }]
      : [];
  return [...withEmail, ...withTax, ...withBoth];
}

/** The subscription close-out will end. Separate from the billing-row target. */
export function expectedOldPlan(
  material: PreviewMaterial,
  completedSteps: readonly string[],
): { subscriptionId: string; status: string | null; ended: boolean } | undefined {
  const subscriptionId = material.closeOut.subscriptionId;
  if (!subscriptionId) return undefined;
  const ended = completedSteps.includes('close_out_old');
  return {
    subscriptionId,
    status: ended ? 'canceled' : material.snapshot.stripeStatus,
    ended,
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
