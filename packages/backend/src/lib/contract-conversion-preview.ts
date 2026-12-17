// Preview stores the plan and writes nothing to the billing row, tenants, or Stripe.
//
// A second preview while this one is still only previewed refreshes the same
// conversion id. The hash changes when any material field changes, including
// the charges and the Stripe snapshot, not only the fourteen dashboard terms.

import { BillingMode } from '@filone/shared';

import type Stripe from 'stripe';

import { cardSetupLink } from './contract-card-setup-token.ts';
import {
  canonicalJson,
  contractAnchor,
  contractCharges,
  feeLookupKey,
  hashContractPreview,
  overageLookupKey,
} from './contract-conversion-charges.ts';
import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import { loadOrg, type LoadedOrg } from './contract-conversion-load.ts';
import {
  closeOutFor,
  customerChangesFor,
  type PreviewMaterial,
} from './contract-conversion-material.ts';
import { conversionStore, type ConversionRecord } from './contract-conversion-record.ts';
import { findContractReplacementRefusal } from './contract-conversion-replace.ts';
import { UnreadableStripePage } from './contract-conversion-pages.ts';
import { listExpandedSubscriptionItems } from './contract-conversion-subscription-items.ts';
import { activeMeterId } from './contract-conversion-prices.ts';
import { adoptShapeMismatch } from './contract-conversion-steps.ts';
import {
  PREVIEW_TTL_MS,
  isCompAllowlisted,
  parseConversionRequest,
  refuseConversion,
  type ParsedConversionRequest,
} from './contract-conversion-terms.ts';

export interface PreviewSuccess {
  ok: true;
  action: 'preview';
  backendConversionId: string;
  backendPreviewHash: string;
  backendPreviewExpiresAt: string;
  heldForCard: boolean;
  cardReady: boolean;
  cardSetupUrl: string | null;
  billingMode: number;
  mode: 'create' | 'adopt';
  anchorAt: string;
  signingDate: string;
  stubDays: number;
  daysInMonth: number;
  stubFeeCents: string;
  stubIncludedTb: string;
  periodFeeCents: string;
  overageCentsPerTbMonth: string;
  cancelAt: string | null;
  termYears: 1 | 2 | 3;
  termEndAt: string;
  renewalNoticeAt: string;
  termInvoices: { at: string; amountCents: string }[];
  comped: PreviewMaterial['charges']['comped'];
  firstPeriod: 'stub' | 'comp';
  firstInvoiceKind: 'stub' | 'full_period';
  firstInvoice: PreviewMaterial['charges']['firstInvoice'];
  nextAutomatic: PreviewMaterial['charges']['nextAutomatic'];
  prices: { feeLookupKey: string; overageLookupKey: string; action: 'reuse' };
  invoiceEffects: PreviewMaterial['invoiceEffects'];
  closeOut: PreviewMaterial['closeOut'];
  openInvoices: PreviewMaterial['snapshot']['openInvoices'];
  customerChanges: PreviewMaterial['customerChanges'];
  cardOnFile: boolean;
}

export async function previewContractConversion(
  input: Parameters<typeof parseConversionRequest>[0],
  deps: ContractConversionDeps,
): Promise<PreviewSuccess> {
  const parsed = parseConversionRequest(input, deps.now);
  assertApprovedComp(parsed, contractAnchor(deps.now), deps);
  const loaded = await loadOrg(parsed.orgId, deps);
  assertConvertible(parsed, loaded);
  const adopted = await assertAdoptShape(parsed, deps);
  const meterId = await activeMeterId(deps);
  const material = buildMaterial({ parsed, loaded, now: deps.now, meterId, adopted });
  assertCanPrice(parsed);
  if (adopted) await assertAdoptedItems(adopted, material, meterId, deps);
  const record = await storePreview(parsed, material, hashContractPreview(material), deps);
  return previewView(record, deps);
}

function assertConvertible(parsed: ParsedConversionRequest, loaded: LoadedOrg): void {
  if (parsed.mode === 'create' && loaded.snapshot.billingMode === BillingMode.Contract) {
    refuseConversion(
      'already_contract',
      'Create mode does not change a contract row. Adopt the hand-built subscription.',
    );
  }
  if (parsed.mode !== 'adopt' || !parsed.terms.stripeSubscriptionId) return;
  const seen = loaded.snapshot.seenSubscriptionId;
  const message = findContractReplacementRefusal(
    {
      ...(loaded.snapshot.billingMode !== null ? { billingMode: loaded.snapshot.billingMode } : {}),
      ...(seen !== null ? { seenSubscriptionId: seen } : {}),
      subscriptionId: parsed.terms.stripeSubscriptionId,
    },
    undefined,
  );
  if (message) refuseConversion('stored_subscription_unusable', message);
}

async function assertAdoptShape(
  parsed: ParsedConversionRequest,
  deps: ContractConversionDeps,
): Promise<Stripe.Subscription | undefined> {
  const subscriptionId = parsed.terms.stripeSubscriptionId;
  if (parsed.mode !== 'adopt' || !subscriptionId) return undefined;
  const subscription = await deps.stripe.subscriptions.retrieve(subscriptionId);
  return subscription;
}

function assertApprovedComp(
  parsed: ParsedConversionRequest,
  anchor: { anchorAt: string },
  deps: ContractConversionDeps,
): void {
  if (parsed.extras.firstPeriod !== 'comp') return;
  if (!isCompAllowlisted(deps.compAllowlist, parsed.orgId, parsed.terms.stripeSubscriptionId)) {
    refuseConversion('comp_not_allowed', 'The org is not on the comp allowlist.');
  }
  const anchorDay = anchor.anchorAt.slice(0, 10);
  if (parsed.terms.contractStartDate !== anchorDay) {
    refuseConversion(
      'comp_not_allowed',
      'A comp starts on the billing anchor day. Only the days before that day are comped.',
    );
  }
}

function assertOverageProration(parsed: ParsedConversionRequest): void {
  if (parsed.extras.firstPeriod === 'comp') return;
  if (parsed.mode === 'adopt' && parsed.terms.proration === 'none') {
    refuseConversion(
      'proration_none_unsupported',
      'An adopted subscription prorates the first invoice. proration none is only the approved comp.',
    );
  }
}

function assertCanPrice(parsed: ParsedConversionRequest): void {
  if (parsed.mode === 'create' && parsed.terms.proration === 'none') {
    refuseConversion(
      'proration_none_unsupported',
      'Create mode does not accept proration none. Adopt a hand-built subscription, or prorate the first period.',
    );
  }
}

async function assertAdoptedItems(
  subscription: Stripe.Subscription,
  material: PreviewMaterial,
  meterId: string,
  deps: ContractConversionDeps,
): Promise<void> {
  const subscriptionId = material.terms.stripeSubscriptionId;
  if (!subscriptionId) return;
  let items;
  try {
    items = await listExpandedSubscriptionItems(subscriptionId, deps);
  } catch (error) {
    if (error instanceof UnreadableStripePage) {
      refuseConversion('adopt_shape_mismatch', 'The subscription items could not be read.');
    }
    throw error;
  }
  const mismatch = adoptShapeMismatch({
    subscription,
    items,
    material,
    meterId,
    now: deps.now,
  });
  if (mismatch) {
    refuseConversion(
      'adopt_shape_mismatch',
      `The hand-built subscription does not match the terms (${mismatch}).`,
    );
  }
}

function buildMaterial(input: {
  parsed: ParsedConversionRequest;
  loaded: LoadedOrg;
  now: Date;
  meterId: string;
  adopted: Stripe.Subscription | undefined;
}): PreviewMaterial {
  const { parsed, loaded, now, meterId, adopted } = input;
  const anchor = contractAnchor(now);
  assertOverageProration(parsed);
  const charges = contractCharges(parsed.terms, parsed.extras, anchor, now);
  const cardOnFile = loaded.snapshot.defaultPaymentMethodId !== null;
  const held = parsed.terms.collectionMethod === 'charge_automatically' && !cardOnFile;
  const snapshot = loaded.snapshot;
  const storedTax = {
    subscriptionId: snapshot.seenSubscriptionId,
    automaticTaxEnabled: snapshot.automaticTaxEnabled,
    status: snapshot.stripeStatus,
    cancelAt: cancelInstant(loaded.subscription?.cancel_at),
  };
  const targetTax = adopted
    ? {
        subscriptionId: adopted.id,
        automaticTaxEnabled: adopted.automatic_tax?.enabled === true,
        status: adopted.status,
        cancelAt: adopted.cancel_at ? new Date(adopted.cancel_at * 1000).toISOString() : null,
      }
    : null;
  const closeOut = closeOutFor({
    mode: parsed.mode,
    targetSubscriptionId: parsed.terms.stripeSubscriptionId,
    seenSubscriptionId: snapshot.seenSubscriptionId,
    stripeStatus: snapshot.stripeStatus,
    cardOnFile,
    billingMode: snapshot.billingMode,
  });
  return {
    orgId: parsed.orgId,
    mode: parsed.mode,
    terms: parsed.terms,
    extras: parsed.extras,
    anchorAt: anchor.anchorAt,
    signingDate:
      parsed.extras.firstPeriod === 'comp' && parsed.extras.signingDate
        ? parsed.extras.signingDate
        : anchor.signingDate,
    stubDays: anchor.stubDays,
    daysInMonth: anchor.daysInMonth,
    charges,
    snapshot,
    customerChanges: customerChangesFor({
      billingEmail: parsed.extras.billingEmail,
      customerEmail: snapshot.customerEmail,
      automaticTaxEnabled: targetTax?.automaticTaxEnabled ?? snapshot.automaticTaxEnabled,
      taxId: parsed.extras.taxId,
    }),
    tax: { stored: storedTax, target: targetTax },
    card: {
      onFile: cardOnFile,
      defaultPaymentMethodId: loaded.snapshot.defaultPaymentMethodId,
      held,
      setupUrl: null,
    },
    closeOut,
    prices: {
      feeLookupKey: feeLookupKey(parsed.terms),
      overageLookupKey: overageLookupKey(
        parsed.terms,
        parsed.extras.capTb,
        charges.overageCentsPerTbMonth,
        meterId,
      ),
    },
    invoiceEffects: {
      openInvoiceIdsLeftOpen: [...snapshot.openInvoices.map((invoice) => invoice.id)].sort(),
      closeOutCreatesInvoice: closeOut.action === 'final_usage_bill',
      firstInvoiceHeldAsDraft: true,
    },
  };
}

function cardHeldForThisPreview(
  open: ConversionRecord | undefined,
  material: PreviewMaterial,
  hash: string,
): Pick<ConversionRecord, 'cardPaymentMethodId' | 'cardSetupSessionId' | 'cardSetupSessionIds'> {
  if (!open || !sameContractIgnoringCard(open, material, hash)) return {};
  return {
    ...(open.cardPaymentMethodId ? { cardPaymentMethodId: open.cardPaymentMethodId } : {}),
    ...(open.cardSetupSessionId ? { cardSetupSessionId: open.cardSetupSessionId } : {}),
    ...(open.cardSetupSessionIds ? { cardSetupSessionIds: open.cardSetupSessionIds } : {}),
  };
}

function sameContractIgnoringCard(
  open: ConversionRecord,
  material: PreviewMaterial,
  hash: string,
): boolean {
  if (open.previewHash === hash) return true;
  // Saving the card changes the customer default, the hold, and close-out collection.
  // Those follow the card. A change to the contract itself drops it.
  return (
    canonicalJson(withoutCardEffects(open.material)) === canonicalJson(withoutCardEffects(material))
  );
}

function withoutCardEffects(material: PreviewMaterial): PreviewMaterial {
  return {
    ...material,
    snapshot: { ...material.snapshot, defaultPaymentMethodId: null },
    card: { onFile: false, defaultPaymentMethodId: null, held: false, setupUrl: null },
    closeOut: { ...material.closeOut, collection: null },
  };
}

async function storePreview(
  parsed: ParsedConversionRequest,
  material: PreviewMaterial,
  hash: string,
  deps: ContractConversionDeps,
): Promise<ConversionRecord> {
  const store = conversionStore(deps.dynamo, deps.billingTableName);
  const open = await store.openFor(parsed.orgId);
  if (open && open.state !== 'previewed') {
    refuseConversion('conversion_in_progress', 'This org already has an open conversion.');
  }
  const record: ConversionRecord = {
    orgId: parsed.orgId,
    conversionId: open?.conversionId ?? deps.newId(),
    state: 'previewed',
    version: (open?.version ?? 0) + 1,
    attempt: 0,
    previewHash: hash,
    previewExpiresAt: new Date(deps.now.getTime() + PREVIEW_TTL_MS).toISOString(),
    material,
    requesterId: parsed.requester.id,
    completedSteps: [],
    anythingWritten: false,
    safeToClose: true,
    outcomeUncertain: false,
    ...cardHeldForThisPreview(open, material, hash),
  };
  await store.putPreview(record);
  return record;
}

export function previewView(
  record: ConversionRecord,
  deps: ContractConversionDeps,
): PreviewSuccess {
  const material = record.material;
  return {
    ok: true,
    action: 'preview',
    backendConversionId: record.conversionId,
    backendPreviewHash: record.previewHash,
    backendPreviewExpiresAt: record.previewExpiresAt,
    heldForCard: material.card.held && !record.cardPaymentMethodId,
    cardReady: Boolean(record.cardPaymentMethodId),
    cardSetupUrl: cardSetupLink({
      secret: deps.cardSetupTokenSecret,
      baseUrl: deps.cardSetupBaseUrl,
      enabled: deps.cardConversionEnabled,
      record,
      now: deps.now,
    }),
    billingMode: material.charges.billingMode,
    mode: material.mode,
    anchorAt: material.anchorAt,
    signingDate: material.signingDate,
    stubDays: material.stubDays,
    daysInMonth: material.daysInMonth,
    stubFeeCents: material.charges.stubFeeCents,
    stubIncludedTb: material.charges.stubIncludedTb,
    periodFeeCents: material.charges.periodFeeCents,
    overageCentsPerTbMonth: material.charges.overageCentsPerTbMonth,
    cancelAt: material.charges.cancelAt,
    termYears: material.charges.termYears,
    termEndAt: material.charges.termEndAt,
    renewalNoticeAt: material.charges.renewalNoticeAt,
    termInvoices: material.charges.termInvoices,
    comped: material.charges.comped,
    firstPeriod: material.extras.firstPeriod,
    firstInvoiceKind: material.charges.firstInvoiceKind,
    firstInvoice: material.charges.firstInvoice,
    nextAutomatic: material.charges.nextAutomatic,
    prices: { ...material.prices, action: 'reuse' },
    invoiceEffects: material.invoiceEffects,
    closeOut: material.closeOut,
    openInvoices: material.snapshot.openInvoices,
    customerChanges: material.customerChanges,
    cardOnFile: material.card.onFile,
  };
}

function cancelInstant(cancelAt: number | null | undefined): string | null {
  if (!cancelAt) return null;
  return new Date(cancelAt * 1000).toISOString();
}
