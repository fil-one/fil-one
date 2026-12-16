import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  TransactionCanceledException,
  UpdateItemCommand,
  type AttributeValue,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { BillingMode, SubscriptionStatus } from '@filone/shared';
import { mockClient } from 'aws-sdk-client-mock';
import { readFileSync } from 'node:fs';
import type Stripe from 'stripe';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  applyContractConversion,
  holdContractInvoice,
  releaseFirstInvoice,
} from './contract-conversion-apply.ts';
import { freezeBlockedClaim } from './contract-conversion-blocked-claim.ts';
import { holdReadBack, invoiceSnapshotDigest } from './contract-conversion-invoice-match.ts';
import { allPayments, zeroDollarSettlement } from './contract-conversion-invoice-payments.ts';
import { reconcileEmailSend } from './contract-conversion-release-send.ts';
import { statusContractConversion } from './contract-conversion-status.ts';
import type { ContractConversionDeps, ConversionStripe } from './contract-conversion-deps.ts';
import { previewContractConversion } from './contract-conversion-preview.ts';
import { collectInvoiceForRelease } from './contract-conversion-release.ts';
import { dispatchContractConversion } from './contract-conversion-dispatch.ts';
import {
  graduatedOverageCents,
  includedUnits,
  overageUnitAmount,
} from './contract-conversion-prices.ts';
import { CREATE_STEPS } from './contract-conversion-steps.ts';
import { ContractConversionRefused } from './contract-conversion-terms.ts';

const ORG = 'any-org';
const CUSTOMER = 'cus_any';
const OLD = 'sub_selfserve';
const METER = 'mtr_any';
const METER_EVENT = 'gb_month_meter';
const NOW = new Date('2026-12-15T18:00:00.000Z');
const PERIOD_START = Math.floor(Date.parse('2026-12-01T00:00:00.000Z') / 1000);
const PERIOD_END = Math.floor(Date.parse('2027-02-01T00:00:00.000Z') / 1000);

const ddb = mockClient(DynamoDBClient);

function licensed(): Stripe.SubscriptionItem {
  return {
    id: 'si_base',
    quantity: 1,
    price: {
      id: 'price_base',
      currency: 'usd',
      unit_amount: 120000,
      recurring: { interval: 'month', usage_type: 'licensed' },
    },
  } as Stripe.SubscriptionItem;
}

function metered(): Stripe.SubscriptionItem {
  return {
    id: 'si_meter',
    quantity: 1,
    price: {
      id: 'price_meter',
      currency: 'usd',
      unit_amount: 0,
      recurring: { interval: 'month', usage_type: 'metered', meter: METER },
    },
    current_period_start: PERIOD_START,
    current_period_end: PERIOD_END,
  } as Stripe.SubscriptionItem;
}

interface World {
  deps: ContractConversionDeps;
  calls: { name: string; args: unknown[] }[];
  row: () => Record<string, unknown>;
  subscription: (id: string) => Stripe.Subscription | undefined;
  customer: Stripe.Customer;
  invoices: Stripe.Invoice[];
  priceList: {
    id: string;
    active?: boolean;
    livemode?: boolean;
    lookup_key?: string | null;
    currency?: string;
    unit_amount?: number | null;
    billing_scheme?: string | null;
    tiers_mode?: string | null;
    tiers?: {
      up_to: number | null;
      unit_amount?: number | null;
      unit_amount_decimal?: string | null;
      flat_amount?: number | null;
    }[];
    recurring?: {
      interval?: string;
      interval_count?: number;
      usage_type?: string;
      meter?: string | null;
    } | null;
  }[];
  failSaveOnce: boolean;
  failSaveOnStep?: string;
  conflictOnce: boolean;
  conflictOnInvoice: boolean;
  failItemOnce: boolean;
  failEmailOnce: boolean;
  failFinishReleaseOnce: boolean;
  failReleaseClearOnce: boolean;
  paymentIntents: Map<
    string,
    { id: string; status: string; amount_received: number; payment_method: string | null }
  >;
  charges: Map<
    string,
    {
      id: string;
      status?: string;
      amount?: number;
      amount_captured?: number;
      payment_method?: string | null;
    }
  >;
  extraLines: Map<string, Stripe.InvoiceLineItem[]>;
  loseInvoiceClaimOnce: boolean;
  loseRejectOnce: boolean;
  loseUncertainOnce: boolean;
  loseFeeItemOnce: boolean;
  loseFeeItemDifferent: boolean;
  loseConfirmOnce: boolean;
  failConfirmOnce: boolean;
  loseMismatchOnce: boolean;
  conflictMismatchLines: boolean;
  blockMismatchWrites: boolean;
  cardIntentPresent: boolean;
  versionConflicts: number;
  conflictUnconfirmedOnce: boolean;
  /** The claim loses to a confirmed snapshot of the same invoice with a different amount. */
  conflictSameInvoiceOnce: boolean;
  workerConfirmsHold: boolean;
  /** When set, the next resolve transaction stores this residual and cancels. */
  plantResolveWinner?: { note: string; omitProof?: boolean; actorId?: string; at?: string };
  /** The next card-default update throws before the customer changes. */
  failCardUpdateOnce: boolean;
  /** The next invoice retrieve throws once. */
  failInvoiceRetrieveOnce: boolean;
  /** Finalize writes a due date, as Stripe does for a sent invoice. */
  setDueDateOnFinalize: boolean;
  /** The next subscription-item list ends with an empty continuation page. */
  emptyItemsPage: boolean;
  /** How many subscription-item lists have run while emptyItemsPage is set. */
  itemsListCount: number;
  /** The next invoice pay declines once. */
  failPayOnce: boolean;
  /** The next hold confirm loses without writing. */
  loseConfirmWithoutWrite: boolean;
  /** During the first-invoice claim, another conversion tags that draft. */
  markDuringClaim: boolean;
  /** The next audit put loses to an item that already has this time. */
  plantAuditWinnerAt?: string;
  eventPageIndex: number;
  eventPages?: {
    data: {
      id?: string;
      type?: string;
      created?: number;
      data?: { object?: { id?: string } };
    }[];
    has_more: boolean;
  }[];
  onFeeItem?: () => Promise<void>;
  omitInvoiceOnce?: string;
  idempotency: Set<string>;
  sentInvoiceIds: Set<string>;
  eventsUnreadable: boolean;
  feeInterval: 'month' | 'year';
  feeAmount: number;
  listedOverage?: {
    id: string;
    currency?: string;
    unit_amount?: number | null;
    billing_scheme?: string | null;
    tiers_mode?: string | null;
    tiers?: {
      up_to: number | null;
      unit_amount?: number | null;
      unit_amount_decimal?: string | null;
      flat_amount?: number | null;
    }[];
    recurring?: {
      interval?: string;
      interval_count?: number;
      usage_type?: string;
      meter?: string | null;
    } | null;
  };
  paymentPages: Map<
    string,
    { id?: string; status?: string; payment?: { payment_intent?: unknown } }[]
  >;
}

function world(options?: {
  status?: Stripe.Subscription.Status;
  card?: string | null;
  email?: string | null;
  automaticTax?: boolean;
  billingMode?: string;
  subscriptionId?: string | null;
  deletedAt?: boolean;
  deleting?: boolean;
  applyEnabled?: boolean;
  cardConversionEnabled?: boolean;
  allowlist?: string[];
  approverAllowlist?: string[];
  compAllowlist?: string[];
  selfServePriceId?: string;
  now?: Date;
  clock?: () => Date;
  handBuilt?: Record<string, unknown>;
  subscriptionStatus?: string;
  collectionMethod?: Stripe.Subscription.CollectionMethod;
}): World {
  const items = new Map<string, Record<string, AttributeValue>>();
  const calls: World['calls'] = [];
  const subscriptions = new Map<string, Stripe.Subscription>();
  const customer = {
    id: CUSTOMER,
    email: options?.email === undefined ? 'old@example.com' : options.email,
    invoice_settings: {
      default_payment_method: options?.card === undefined ? 'pm_any' : options.card,
    },
    metadata: { userId: 'user_any' },
  } as unknown as Stripe.Customer;
  const oldId = options?.subscriptionId === undefined ? OLD : options.subscriptionId;
  if (oldId) {
    subscriptions.set(
      oldId,
      subscription(oldId, {
        status: options?.status ?? 'active',
        collection_method: options?.collectionMethod ?? 'charge_automatically',
        automatic_tax: { enabled: options?.automaticTax === true },
      }),
    );
  }
  if (options?.handBuilt)
    subscriptions.set('sub_handbuilt', subscription('sub_handbuilt', options.handBuilt));
  const row: Record<string, unknown> = {
    pk: `ORG#${ORG}`,
    sk: 'SUBSCRIPTION',
    orgId: ORG,
    stripeCustomerId: CUSTOMER,
    ...(options?.subscriptionStatus
      ? { subscriptionStatus: options.subscriptionStatus }
      : options?.status
        ? { subscriptionStatus: options.status }
        : { subscriptionStatus: SubscriptionStatus.Active }),
    ...(oldId ? { subscriptionId: oldId } : {}),
    ...(options?.billingMode ? { billingMode: options.billingMode } : {}),
    ...(options?.deletedAt ? { deletedAt: 'stamp' } : {}),
  };
  items.set(itemKey(row.pk as string, row.sk as string), marshall(row));
  if (!options?.deleting) {
    items.set(itemKey(`ORG#${ORG}`, 'PROFILE'), marshall({ pk: `ORG#${ORG}`, sk: 'PROFILE' }));
  } else {
    items.set(
      itemKey(`ORG#${ORG}`, 'PROFILE'),
      marshall({ pk: `ORG#${ORG}`, sk: 'PROFILE', deleting: true }),
    );
  }
  const state: World = {
    calls,
    customer,
    invoices: [],
    priceList: [],
    failSaveOnce: false,
    conflictOnce: false,
    conflictOnInvoice: false,
    failItemOnce: false,
    failEmailOnce: false,
    failFinishReleaseOnce: false,
    failReleaseClearOnce: false,
    paymentIntents: new Map(),
    charges: new Map(),
    extraLines: new Map(),
    loseInvoiceClaimOnce: false,
    loseRejectOnce: false,
    loseUncertainOnce: false,
    loseFeeItemOnce: false,
    loseFeeItemDifferent: false,
    loseConfirmOnce: false,
    failConfirmOnce: false,
    loseMismatchOnce: false,
    conflictMismatchLines: false,
    blockMismatchWrites: false,
    cardIntentPresent: false,
    versionConflicts: 0,
    conflictUnconfirmedOnce: false,
    conflictSameInvoiceOnce: false,
    workerConfirmsHold: false,
    plantResolveWinner: undefined,
    failCardUpdateOnce: false,
    failInvoiceRetrieveOnce: false,
    setDueDateOnFinalize: false,
    emptyItemsPage: false,
    itemsListCount: 0,
    failPayOnce: false,
    loseConfirmWithoutWrite: false,
    markDuringClaim: false,
    eventPageIndex: 0,
    idempotency: new Set<string>(),
    sentInvoiceIds: new Set<string>(),
    eventsUnreadable: false,
    feeInterval: 'month',
    feeAmount: 120000,
    paymentPages: new Map(),
    row: () => unmarshall(items.get(itemKey(`ORG#${ORG}`, 'SUBSCRIPTION')) ?? {}),
    subscription: (id) => subscriptions.get(id),
    deps: depsFor({ items, subscriptions, calls, state: () => state, options }),
  };
  return state;
}

function depsFor(env: {
  items: Map<string, Record<string, AttributeValue>>;
  subscriptions: Map<string, Stripe.Subscription>;
  calls: World['calls'];
  state: () => World;
  options: Parameters<typeof world>[0];
}): ContractConversionDeps {
  const { items, subscriptions, calls, state, options } = env;
  wireDynamo(items, state);
  const stripe = stripeFor(subscriptions, calls, state);
  return {
    now: options?.now ?? NOW,
    ...(options?.clock ? { clock: options.clock } : {}),
    dynamo: new DynamoDBClient({}),
    billingTableName: 'BillingTable',
    userInfoTableName: 'UserInfoTable',
    stripe,
    isResourceMissing: (error) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === 'resource_missing',
    meterEventName: METER_EVENT,
    ...(options?.selfServePriceId ? { selfServePriceId: options.selfServePriceId } : {}),
    applyEnabled: options?.applyEnabled ?? true,
    cardConversionEnabled: options?.cardConversionEnabled ?? true,
    allowlist: options?.allowlist ?? ['requester-1', 'approver-1'],
    approverAllowlist: options?.approverAllowlist ?? ['approver-1'],
    compAllowlist: options?.compAllowlist ?? [],
    setTenantsActive: async () => {
      calls.push({ name: 'tenants', args: [] });
    },
    newId: () => 'cc_any',
  };
}

function wireDynamo(items: Map<string, Record<string, AttributeValue>>, state: () => World): void {
  ddb.reset();
  ddb.on(GetItemCommand).callsFake((input) => {
    const item = items.get(itemKey(input.Key?.pk?.S, input.Key?.sk?.S));
    return item ? { Item: item } : {};
  });
  ddb.on(PutItemCommand).callsFake((input) => {
    const current = state();
    if (current.failSaveOnce && input.Item?.sk?.S?.startsWith('CONTRACT_CONVERSION#')) {
      const steps = unmarshall(input.Item).completedSteps;
      if (Array.isArray(steps) && steps.includes('create_subscription')) {
        current.failSaveOnce = false;
        throw new Error('save failed');
      }
    }
    const condition = input.ConditionExpression ?? '';
    if (
      condition.includes('attribute_not_exists(sk)') &&
      !condition.includes(' OR ') &&
      input.Item?.sk?.S &&
      items.has(itemKey(input.Item.pk?.S, input.Item.sk?.S))
    ) {
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (current.plantAuditWinnerAt && input.Item?.sk?.S?.startsWith('CONTRACT_AUDIT#')) {
      const at = current.plantAuditWinnerAt;
      current.plantAuditWinnerAt = undefined;
      const planted = unmarshall(input.Item);
      planted.at = at;
      items.set(
        itemKey(input.Item.pk?.S, input.Item.sk?.S),
        marshall(planted, { removeUndefinedValues: true }),
      );
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (input.Item) items.set(itemKey(input.Item.pk?.S, input.Item.sk?.S), input.Item);
    return {};
  });
  ddb.on(UpdateItemCommand).callsFake((input) => {
    const key = itemKey(input.Key?.pk?.S, input.Key?.sk?.S);
    const values = unmarshall(input.ExpressionAttributeValues ?? {});
    const current = items.get(key);
    const plain = current ? unmarshall(current) : { pk: input.Key?.pk?.S, sk: input.Key?.sk?.S };
    const steps = values[':completedSteps'];
    const lastStep = Array.isArray(steps) ? steps.at(-1) : undefined;
    if (
      (state().failSaveOnce && Array.isArray(steps) && steps.includes('create_subscription')) ||
      (state().failSaveOnStep && lastStep === state().failSaveOnStep)
    ) {
      state().failSaveOnce = false;
      state().failSaveOnStep = undefined;
      throw new Error('save failed');
    }
    assertNoKeyUpdate(input.UpdateExpression ?? '', input.ExpressionAttributeNames);
    if (state().conflictOnce && Array.isArray(steps)) {
      state().conflictOnce = false;
      plain.version = Number(plain.version ?? 0) + 1;
      plain.cardPaymentMethodId = 'pm_during_apply';
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().loseUncertainOnce && values[':state'] === 'uncertain') {
      state().loseUncertainOnce = false;
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().loseFeeItemOnce && input.UpdateExpression?.includes('feeInvoiceItemId')) {
      state().loseFeeItemOnce = false;
      if (state().loseFeeItemDifferent) {
        plain.version = Number(plain.version ?? 0) + 1;
        plain.feeInvoiceItemId = 'ii_other';
        items.set(key, marshall(plain, { removeUndefinedValues: true }));
      }
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().loseRejectOnce && input.UpdateExpression?.includes('rejectOperationId')) {
      state().loseRejectOnce = false;
      plain.version = Number(plain.version ?? 0) + 1;
      const mismatch = plain.invoiceMismatch as { invoiceId?: string } | undefined;
      plain.invoiceMismatch = { ...mismatch, review: 'rejected' };
      plain.rejectedBy = 'approver-winner';
      plain.rejectedAt = NOW.toISOString();
      plain.rejectOperationId = `reject-${mismatch?.invoiceId ?? 'in_stub'}`;
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (
      state().conflictSameInvoiceOnce &&
      values[':invoice'] &&
      !input.UpdateExpression?.includes('invoiceHeld')
    ) {
      state().conflictSameInvoiceOnce = false;
      const claimed = values[':invoice'] as { id?: string; amountCents?: string };
      plain.version = Number(plain.version ?? 0) + 1;
      plain.firstInvoice = { ...claimed, waitingForRelease: true };
      plain.invoiceHeld = true;
      plain.draftInvoiceId = 'in_other';
      plain.holdSnapshot = {
        invoiceId: claimed.id,
        status: 'draft',
        autoAdvance: false,
        amountCents: '1',
        currency: 'usd',
        dueDate: null,
        snapshotDigest: 'b'.repeat(64),
        lines: [],
      };
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().conflictUnconfirmedOnce && (values[':firstInvoice'] || values[':invoice'])) {
      state().conflictUnconfirmedOnce = false;
      plain.version = Number(plain.version ?? 0) + 1;
      const claimed = (values[':firstInvoice'] ?? values[':invoice']) as {
        id?: string;
        amountCents?: string;
      };
      plain.firstInvoice = { ...claimed, id: 'in_other' };
      plain.invoiceHeld = false;
      plain.holdSnapshot = {
        invoiceId: 'in_other',
        status: 'draft',
        autoAdvance: false,
        amountCents: claimed.amountCents,
        currency: 'usd',
        dueDate: null,
        snapshotDigest: 'race',
        lines: [],
      };
      plain.draftInvoiceId = 'in_other';
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().workerConfirmsHold && values[':awaitingCycle'] === true) {
      state().workerConfirmsHold = false;
      plain.version = Number(plain.version ?? 0) + 1;
      plain.invoiceHeld = true;
      plain.awaitingCycle = false;
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (
      state().loseConfirmWithoutWrite &&
      input.UpdateExpression?.includes('invoiceHeld') &&
      input.UpdateExpression.includes('holdSnapshot')
    ) {
      state().loseConfirmWithoutWrite = false;
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().failConfirmOnce && input.UpdateExpression?.includes('invoiceHeld')) {
      state().failConfirmOnce = false;
      throw new Error('confirm failed');
    }
    if (state().loseConfirmOnce && input.UpdateExpression?.includes('invoiceHeld')) {
      state().loseConfirmOnce = false;
      const next = { ...plain };
      applySet(next, input.UpdateExpression ?? '', values);
      items.set(key, marshall(next, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().loseMismatchOnce && input.UpdateExpression?.includes('invoiceMismatch')) {
      state().loseMismatchOnce = false;
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().conflictMismatchLines && input.UpdateExpression?.includes('invoiceMismatch')) {
      state().conflictMismatchLines = false;
      const requested = values[':mismatch'] as { amountCents?: string };
      plain.invoiceMismatch = {
        ...requested,
        lines: [{ description: 'other', amountCents: requested.amountCents ?? '0' }],
      };
      plain.version = Number(plain.version ?? 0) + 1;
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().blockMismatchWrites && input.UpdateExpression?.includes('invoiceMismatch')) {
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().cardIntentPresent && input.UpdateExpression?.includes('cardSetIntentId')) {
      state().cardIntentPresent = false;
      plain.cardSetIntentId = values[':method'];
      plain.version = Number(values[':seen'] ?? plain.version) + 5;
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (state().conflictOnInvoice && (values[':firstInvoice'] || values[':invoice'])) {
      state().conflictOnInvoice = false;
      plain.version = Number(plain.version ?? 0) + 1;
      const claimed = (values[':firstInvoice'] ?? values[':invoice']) as { id?: string };
      plain.firstInvoice = { ...claimed, id: 'in_other' };
      plain.invoiceHeld = true;
      plain.holdSnapshot = {
        invoiceId: 'in_other',
        status: 'draft',
        autoAdvance: false,
        amountCents: (claimed as { amountCents?: string }).amountCents ?? '0',
        currency: (claimed as { currency?: string }).currency ?? 'usd',
        dueDate: (claimed as { dueDate?: string | null }).dueDate ?? null,
        snapshotDigest: 'race',
        lines: [],
      };
      plain.draftInvoiceId = 'in_other';
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (
      state().loseInvoiceClaimOnce &&
      input.ConditionExpression?.includes('attribute_not_exists(firstInvoice)') &&
      values[':invoice']
    ) {
      state().loseInvoiceClaimOnce = false;
      plain.version = Number(plain.version ?? 0) + 1;
      const claimed = values[':invoice'] as { id?: string };
      plain.firstInvoice = { ...claimed, id: 'in_winner' };
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (
      state().markDuringClaim &&
      input.ConditionExpression?.includes('attribute_not_exists(firstInvoice)')
    ) {
      state().markDuringClaim = false;
      const claimed = values[':invoice'] as { id?: string } | undefined;
      const invoice = state().invoices.find((item) => item.id === claimed?.id);
      if (invoice) {
        invoice.metadata = { ...(invoice.metadata ?? {}), filone_conversion_id: 'cc_other' };
      }
    }
    if (state().failFinishReleaseOnce && input.UpdateExpression?.includes('releasedAt')) {
      state().failFinishReleaseOnce = false;
      plain.version = Number(plain.version ?? 0) + 1;
      items.set(key, marshall(plain, { removeUndefinedValues: true }));
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    if (
      state().failReleaseClearOnce &&
      input.UpdateExpression?.includes('REMOVE') &&
      input.UpdateExpression.includes('releasingBy') &&
      !input.UpdateExpression.includes('firstInvoice')
    ) {
      state().failReleaseClearOnce = false;
      throw new Error('clear crashed');
    }
    if (!updateAllowed(plain, input.ConditionExpression ?? '', values)) {
      if (input.Key?.sk?.S?.startsWith('CONTRACT_CONVERSION#')) state().versionConflicts += 1;
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    const next = { ...plain };
    if (input.Key?.sk?.S === 'CONTRACT_CONVERSION_LEASE') {
      applySet(next, input.UpdateExpression ?? '', values);
      if (values[':none'] !== undefined) next.conversionId = values[':none'];
      if (values[':now'] !== undefined) next.touchedAt = values[':now'];
    } else {
      applySet(next, input.UpdateExpression ?? '', values);
      const removed = input.UpdateExpression?.split('REMOVE')[1];
      if (removed) {
        for (const name of removed.split(',')) {
          const field = name.trim();
          if (field && !field.startsWith('#')) delete next[field];
        }
      }
      if (values[':pm']) next.cardPaymentMethodId = values[':pm'];
      if (values[':session'] && input.UpdateExpression?.includes('cardSetupSessionId')) {
        const sessions = Array.isArray(next.cardSetupSessionIds) ? next.cardSetupSessionIds : [];
        next.cardSetupSessionId = values[':session'];
        next.cardSetupSessionIds = [...sessions, values[':session']];
      }
    }
    items.set(key, marshall(next, { removeUndefinedValues: true }));
    return {};
  });
  ddb.on(TransactWriteItemsCommand).callsFake((input) => {
    const winner = state().plantResolveWinner;
    const transact = input.TransactItems ?? [];
    const resolving = transact.some((item: { Update?: { UpdateExpression?: string } }) =>
      item.Update?.UpdateExpression?.includes('resolveResult'),
    );
    if (winner && resolving) {
      state().plantResolveWinner = undefined;
      plantResolveWinner(items, transact, winner);
      throw canceled([{ Code: 'TransactionCanceled' }]);
    }
    return applyTransaction(items, transact);
  });
}

function canClaim(plain: Record<string, unknown>, values: Record<string, unknown>): boolean {
  if (plain.state === 'previewed' && values[':attempt'] === 1) return true;
  if (plain.state === 'failed' && plain.attempt === values[':prior']) return true;
  if (plain.state === 'applying' && plain.attempt === values[':attempt']) {
    const expiresAt = plain.applyExpiresAt;
    const now = values[':now'];
    if (expiresAt === undefined) return true;
    return typeof expiresAt === 'string' && typeof now === 'string' && expiresAt < now;
  }
  return false;
}

function updateAllowed(
  plain: Record<string, unknown>,
  condition: string,
  values: Record<string, unknown>,
): boolean {
  if (condition.includes('conversionId = :id') && plain.conversionId !== values[':id'])
    return false;
  if (condition.includes('version = :seen') && plain.version !== values[':seen']) return false;
  if (condition.includes('firstInvoice.waitingForRelease = :waiting')) {
    const held = plain.firstInvoice as { id?: string; waitingForRelease?: boolean } | undefined;
    if (held?.waitingForRelease !== values[':waiting']) return false;
    if (plain.invoiceHeld !== values[':held']) return false;
    if (held?.id !== values[':id']) return false;
  }
  if (condition.includes('attribute_not_exists(#invoiceHeld)') && plain.invoiceHeld === true) {
    return false;
  }
  if (condition.includes('version = :version') && plain.version !== values[':version'])
    return false;
  if (condition.includes('previewHash = :hash') && plain.previewHash !== values[':hash'])
    return false;
  if (
    condition.includes('attribute_not_exists(firstInvoice)') &&
    plain.firstInvoice !== undefined
  ) {
    return false;
  }
  if (condition.includes('attribute_not_exists(releasedAt)') && plain.releasedAt !== undefined) {
    return false;
  }
  if (condition.includes('AND releasingBy = :actor') && plain.releasingBy !== values[':actor']) {
    return false;
  }
  if (
    condition.includes('releasingUntil') &&
    !condition.includes('OR releasingBy = :actor') &&
    typeof plain.releasingUntil === 'string' &&
    typeof values[':now'] === 'string' &&
    plain.releasingUntil >= values[':now']
  ) {
    return false;
  }
  if (condition.includes('#state = :succeeded') && plain.state !== 'succeeded') return false;
  if (condition.includes('<> :rejectedReview')) {
    const mismatch = plain.invoiceMismatch as { review?: string } | undefined;
    if (mismatch?.review === values[':rejectedReview']) return false;
  }
  if (condition.includes('#state = :from') && plain.state !== values[':from']) return false;
  if (
    condition.includes('anythingWritten = :nothing') &&
    plain.anythingWritten !== values[':nothing']
  ) {
    return false;
  }
  if (
    condition.includes('outcomeUncertain = :certain') &&
    plain.outcomeUncertain !== values[':certain']
  ) {
    return false;
  }
  if (
    condition.includes('releaseOperationId = :op') &&
    plain.releaseOperationId !== values[':op']
  ) {
    return false;
  }
  if (condition.includes('emailSendState = :uncertain')) {
    const allowed = [values[':uncertain']];
    if (condition.includes('emailSendState = :prepared')) allowed.push(values[':prepared']);
    if (!allowed.includes(plain.emailSendState)) return false;
  }
  if (
    condition.includes('emailSendOperationId = :emailOp') &&
    plain.emailSendOperationId !== values[':emailOp']
  ) {
    return false;
  }
  if (condition.includes('invoiceMismatch.#review = :pendingReview')) {
    const mismatch = plain.invoiceMismatch as
      | {
          review?: string;
          invoiceId?: string;
          amountCents?: string;
          currency?: string;
          lineFingerprint?: string;
          snapshotDigest?: string;
        }
      | undefined;
    if (!mismatch || mismatch.review !== values[':pendingReview']) return false;
    if (mismatch.invoiceId !== values[':reviewedInvoice']) return false;
    if (mismatch.amountCents !== values[':reviewedAmount']) return false;
    if (
      values[':reviewedCurrency'] !== undefined &&
      mismatch.currency !== values[':reviewedCurrency']
    ) {
      return false;
    }
    if (
      values[':reviewedFingerprint'] !== undefined &&
      mismatch.lineFingerprint !== values[':reviewedFingerprint']
    ) {
      return false;
    }
    if (
      values[':reviewedDigest'] !== undefined &&
      mismatch.snapshotDigest !== values[':reviewedDigest']
    ) {
      return false;
    }
  }
  if (
    condition.includes('invoiceMismatch.#review = :pending') &&
    !condition.includes(':pendingReview')
  ) {
    const mismatch = plain.invoiceMismatch as { review?: string } | undefined;
    if (mismatch && mismatch.review !== values[':pending']) return false;
  }
  if (
    condition.includes('attribute_not_exists(feeInvoiceItemId)') &&
    plain.feeInvoiceItemId !== undefined &&
    plain.feeInvoiceItemId !== values[':item']
  ) {
    return false;
  }
  if (
    condition.includes('attribute_not_exists(cardPaymentMethodId)') &&
    plain.cardPaymentMethodId !== undefined
  ) {
    return false;
  }
  if (condition.includes('changedHoldObservation.holdSnapshot.readAt < :readAt')) {
    const observation = plain.changedHoldObservation as
      | { holdSnapshot?: { readAt?: string } }
      | undefined;
    const existing = observation?.holdSnapshot?.readAt;
    const incoming = values[':readAt'];
    if (typeof existing === 'string' && typeof incoming === 'string' && !(existing < incoming)) {
      return false;
    }
  }
  if (condition.includes('holdSnapshot.snapshotDigest = :digest')) {
    const snapshot = plain.holdSnapshot as { snapshotDigest?: string } | undefined;
    if (snapshot?.snapshotDigest && snapshot.snapshotDigest !== values[':digest']) return false;
  }
  if (
    condition.includes('attribute_not_exists(draftInvoiceId)') &&
    plain.draftInvoiceId !== undefined &&
    plain.draftInvoiceId !== values[':draft']
  ) {
    return false;
  }
  if (
    condition.includes('#state = :applying') &&
    plain.state !== values[':applying'] &&
    plain.state !== 'applying'
  ) {
    return false;
  }
  return true;
}

function assertNoKeyUpdate(expression: string, names?: Record<string, string>): void {
  const resolved = expression.replace(/#[A-Za-z0-9_]+/gu, (token) => {
    return names?.[token] ?? token.slice(1);
  });
  const remove = resolved.split(/\bREMOVE\b/u)[1] ?? '';
  const set = (resolved.split(/\bREMOVE\b/u)[0] ?? '').replace(/^\s*SET\s+/u, '');
  const tokens = [
    ...set.split(',').map((clause) => clause.split('=')[0]?.trim() ?? ''),
    ...remove.split(',').map((token) => token.trim()),
  ];
  for (const token of tokens) {
    if (token === 'pk' || token === 'sk') {
      const error = new Error('Cannot update key attributes');
      error.name = 'ValidationException';
      throw error;
    }
  }
}

function plantResolveWinner(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
    };
  }[],
  winner: { note: string; omitProof?: boolean; actorId?: string; at?: string },
): void {
  const note = winner.note;
  const omitProof = winner.omitProof === true;
  const actorId = winner.actorId ?? 'approver-winner';
  const at = winner.at ?? NOW.toISOString();
  const record = transact.find((item) =>
    item.Update?.UpdateExpression?.includes('resolveResult'),
  )?.Update;
  if (!record?.Key) return;
  const key = itemKey(record.Key.pk?.S, record.Key.sk?.S);
  const plain = unmarshall(items.get(key) ?? {});
  const attempt = typeof plain.attempt === 'number' ? plain.attempt : 1;
  const conversionId = String(plain.conversionId ?? '');
  const residual = {
    billingMode: null,
    subscriptionStatus: null,
    subscriptionId: null,
    stripeCustomerId: null,
    liveStatus: null,
    liveBillingMode: null,
    blocksNewCreate: false,
    rowMatchesLiveSubscription: true,
    note,
  };
  plain.state = 'abandoned';
  if (!omitProof) {
    plain.resolvedBy = actorId;
    plain.resolvedAt = at;
    plain.terminalOperationId = `resolve-${conversionId}-${attempt}-abandoned`;
  }
  plain.resolveResidual = residual;
  plain.resolveResult = {
    ok: true,
    action: 'resolve',
    state: 'abandoned',
    attempt,
    stripeSubscriptionId: null,
    residual,
  };
  items.set(key, marshall(plain, { removeUndefinedValues: true }));
}

function applyTerminal(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Put?: { Item?: Record<string, AttributeValue>; ConditionExpression?: string };
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  const record = transact.find(
    (item) => item.Update?.Key?.sk?.S !== 'CONTRACT_CONVERSION_LEASE',
  )?.Update;
  const lease = transact.find(
    (item) => item.Update?.Key?.sk?.S === 'CONTRACT_CONVERSION_LEASE',
  )?.Update;
  if (!record || !lease) throw canceled([{ Code: 'ConditionalCheckFailed' }]);
  const key = itemKey(record.Key?.pk?.S, record.Key?.sk?.S);
  const plain = unmarshall(items.get(key) ?? {});
  const values = unmarshall(record.ExpressionAttributeValues ?? {});
  assertNoKeyUpdate(record.UpdateExpression ?? '', record.ExpressionAttributeNames);
  const leaseKey = itemKey(lease.Key?.pk?.S, lease.Key?.sk?.S);
  const leasePlain = unmarshall(items.get(leaseKey) ?? {});
  const leaseValues = unmarshall(lease.ExpressionAttributeValues ?? {});
  if (!updateAllowed(plain, record.ConditionExpression ?? '', values)) {
    throw canceled([{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }]);
  }
  if (leasePlain.conversionId !== leaseValues[':id']) {
    throw canceled([{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }]);
  }
  const next = { ...plain };
  applySet(next, record.UpdateExpression ?? '', values);
  items.set(key, marshall(next, { removeUndefinedValues: true }));
  leasePlain.conversionId = leaseValues[':none'];
  items.set(leaseKey, marshall(leasePlain, { removeUndefinedValues: true }));
  for (const entry of transact) {
    const put = entry.Put;
    if (!put?.Item) continue;
    const audit = unmarshall(put.Item);
    const auditKey = itemKey(String(audit.pk), String(audit.sk));
    if (items.has(auditKey) && put.ConditionExpression?.includes('attribute_not_exists')) {
      throw canceled([{ Code: 'ConditionalCheckFailed' }]);
    }
    items.set(auditKey, put.Item);
  }
  return {};
}

function applySet(
  next: Record<string, unknown>,
  expression: string,
  values: Record<string, unknown>,
): void {
  const body = (expression.split('REMOVE')[0] ?? '').replace(/^SET\s+/u, '');
  for (const clause of body.split(',')) {
    const [left, right] = clause.split('=').map((part) => part.trim());
    if (!left || !right || right.includes('if_not_exists') || right.includes('list_append'))
      continue;
    const name = left.startsWith('#') ? left.slice(1) : left;
    if (Object.hasOwn(values, right)) next[name] = values[right];
  }
}

function applyTransaction(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    ConditionCheck?: { Key?: Record<string, AttributeValue> };
    Put?: {
      Item?: Record<string, AttributeValue>;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  if (transact.length > 0 && transact.every((item) => item.Put)) {
    return applyPreviewPuts(items, transact);
  }
  if (transact.some((item) => item.Update?.UpdateExpression?.includes('lastErrorCode'))) {
    return applyExpired(items, transact);
  }
  if (transact.some((item) => item.Update?.UpdateExpression?.includes('applyExpiresAt'))) {
    return applyClaim(items, transact);
  }
  if (transact.some((item) => item.Update?.Key?.sk?.S === 'CONTRACT_CONVERSION_LEASE')) {
    return applyTerminal(items, transact);
  }
  if (
    transact.some((item) => item.Update?.UpdateExpression?.includes('emailSendState')) &&
    transact.some((item) => item.Put)
  ) {
    return applyEmailReconcile(items, transact);
  }
  const profileKey = transact[0]?.ConditionCheck?.Key;
  const profile = profileKey ? items.get(itemKey(profileKey.pk?.S, profileKey.sk?.S)) : undefined;
  if (!profile || Object.hasOwn(profile, 'deleting')) {
    throw canceled([{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }]);
  }
  const update = transact[1]?.Update;
  const key = itemKey(update?.Key?.pk?.S, update?.Key?.sk?.S);
  const row = unmarshall(items.get(key) ?? {});
  const values = update?.ExpressionAttributeValues ?? {};
  if (!rowMatches(row, update?.ConditionExpression ?? '', values)) {
    throw canceled([{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }]);
  }
  if (values[':to']?.S) row.subscriptionStatus = values[':to'].S;
  if (values[':billingMode']?.S) {
    row.billingMode = values[':billingMode'].S;
    row.subscriptionId = values[':subscriptionId']?.S;
  }
  if (values[':termEndAt']?.S) row.termEndAt = values[':termEndAt'].S;
  if (values[':renewalNoticeAt']?.S) row.renewalNoticeAt = values[':renewalNoticeAt'].S;
  if (values[':termYears']?.N) row.termYears = Number(values[':termYears'].N);
  if (values[':autoRenew'] && 'BOOL' in values[':autoRenew']) {
    row.autoRenew = values[':autoRenew'].BOOL;
  }
  row.updatedAt = values[':now']?.S;
  delete row.gracePeriodEndsAt;
  delete row.canceledAt;
  delete row.lastPaymentFailedAt;
  items.set(key, marshall(row, { removeUndefinedValues: true }));
  return {};
}

function applyEmailReconcile(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Put?: {
      Item?: Record<string, AttributeValue>;
      ConditionExpression?: string;
    };
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  const update = transact.find((item) =>
    item.Update?.UpdateExpression?.includes('emailSendState'),
  )?.Update;
  const put = transact.find((item) => item.Put)?.Put;
  const key = itemKey(update?.Key?.pk?.S, update?.Key?.sk?.S);
  const current = items.get(key);
  const plain = current ? unmarshall(current) : {};
  const values = unmarshall(update?.ExpressionAttributeValues ?? {});
  if (!updateAllowed(plain, update?.ConditionExpression ?? '', values)) {
    throw canceled([{ Code: 'ConditionalCheckFailed' }]);
  }
  const next = { ...plain };
  applySet(next, update?.UpdateExpression ?? '', values);
  items.set(key, marshall(next, { removeUndefinedValues: true }));
  if (put?.Item) {
    const audit = unmarshall(put.Item);
    const auditKey = itemKey(String(audit.pk), String(audit.sk));
    if (items.has(auditKey) && put.ConditionExpression?.includes('attribute_not_exists')) {
      throw canceled([{ Code: 'ConditionalCheckFailed' }]);
    }
    items.set(auditKey, put.Item);
  }
  return {};
}

function applyPreviewPuts(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Put?: {
      Item?: Record<string, AttributeValue>;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  const writes: { key: string; item: Record<string, AttributeValue> }[] = [];
  for (const entry of transact) {
    const put = entry.Put;
    if (!put?.Item) continue;
    const plain = unmarshall(put.Item);
    const key = itemKey(String(plain.pk), String(plain.sk));
    const values = unmarshall(put.ExpressionAttributeValues ?? {});
    const current = items.get(key);
    const existing = current ? unmarshall(current) : undefined;
    const lease = plain.sk === 'CONTRACT_CONVERSION_LEASE';
    const allowed = lease
      ? !existing ||
        existing.conversionId === values[':id'] ||
        existing.conversionId === values[':none'] ||
        existing.conversionId === undefined
      : !existing || (existing.state === 'previewed' && existing.version === values[':prior']);
    if (!allowed)
      throw canceled([{ Code: 'ConditionalCheckFailed' }, { Code: 'ConditionalCheckFailed' }]);
    writes.push({ key, item: put.Item });
  }
  for (const write of writes) items.set(write.key, write.item);
  return {};
}

function applyExpired(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  const leaseUpdate = transact.find(
    (item) => item.Update?.Key?.sk?.S === 'CONTRACT_CONVERSION_LEASE',
  );
  const recordUpdate = transact.find((item) =>
    item.Update?.UpdateExpression?.includes('lastErrorCode'),
  );
  for (const update of [leaseUpdate?.Update, recordUpdate?.Update]) {
    assertNoKeyUpdate(update?.UpdateExpression ?? '', update?.ExpressionAttributeNames);
  }
  const leaseValues = unmarshall(leaseUpdate?.Update?.ExpressionAttributeValues ?? {});
  const leaseKey = itemKey(leaseUpdate?.Update?.Key?.pk?.S, leaseUpdate?.Update?.Key?.sk?.S);
  const lease = unmarshall(items.get(leaseKey) ?? {});
  const recordValues = unmarshall(recordUpdate?.Update?.ExpressionAttributeValues ?? {});
  const recordKey = itemKey(recordUpdate?.Update?.Key?.pk?.S, recordUpdate?.Update?.Key?.sk?.S);
  const record = unmarshall(items.get(recordKey) ?? {});
  const expired =
    typeof record.applyExpiresAt === 'string' &&
    typeof recordValues[':now'] === 'string' &&
    record.applyExpiresAt < recordValues[':now'];
  if (
    lease.conversionId !== leaseValues[':id'] ||
    record.state !== 'applying' ||
    record.attempt !== recordValues[':attempt'] ||
    record.version !== recordValues[':seen'] ||
    !expired
  ) {
    throw canceled([{ Code: 'ConditionalCheckFailed' }, { Code: 'ConditionalCheckFailed' }]);
  }
  lease.touchedAt = leaseValues[':now'];
  record.state = 'failed';
  record.lastFailedStep = recordValues[':step'];
  record.lastErrorCode = recordValues[':code'];
  record.lastErrorMessage = recordValues[':message'];
  record.outcomeUncertain = recordValues[':uncertain'];
  record.safeToClose = recordValues[':safe'];
  record.updatedAt = recordValues[':now'];
  record.version = recordValues[':next'];
  items.set(leaseKey, marshall(lease, { removeUndefinedValues: true }));
  items.set(recordKey, marshall(record, { removeUndefinedValues: true }));
  return {};
}

function applyClaim(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    Update?: {
      Key?: Record<string, AttributeValue>;
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
  const leaseUpdate = transact.find(
    (item) => item.Update?.Key?.sk?.S === 'CONTRACT_CONVERSION_LEASE',
  );
  const recordUpdate = transact.find((item) =>
    item.Update?.UpdateExpression?.includes('applyExpiresAt'),
  );
  const leaseValues = unmarshall(leaseUpdate?.Update?.ExpressionAttributeValues ?? {});
  const leaseKey = itemKey(leaseUpdate?.Update?.Key?.pk?.S, leaseUpdate?.Update?.Key?.sk?.S);
  const lease = unmarshall(items.get(leaseKey) ?? {});
  const recordValues = unmarshall(recordUpdate?.Update?.ExpressionAttributeValues ?? {});
  const recordKey = itemKey(recordUpdate?.Update?.Key?.pk?.S, recordUpdate?.Update?.Key?.sk?.S);
  const record = unmarshall(items.get(recordKey) ?? {});
  assertNoKeyUpdate(
    recordUpdate?.Update?.UpdateExpression ?? '',
    recordUpdate?.Update?.ExpressionAttributeNames,
  );
  if (
    lease.conversionId !== leaseValues[':id'] ||
    record.version !== recordValues[':version'] ||
    record.previewHash !== recordValues[':hash'] ||
    !canClaim(record, recordValues)
  ) {
    throw canceled([{ Code: 'ConditionalCheckFailed' }, { Code: 'ConditionalCheckFailed' }]);
  }
  lease.touchedAt = leaseValues[':now'];
  record.state = 'applying';
  record.attempt = recordValues[':attempt'];
  record.approverId = recordValues[':approver'];
  record.updatedAt = recordValues[':now'];
  record.applyExpiresAt = recordValues[':expires'];
  record.version = recordValues[':next'];
  if (recordValues[':uncertain'] === true) {
    record.outcomeUncertain = true;
    record.safeToClose = false;
  }
  items.set(leaseKey, marshall(lease, { removeUndefinedValues: true }));
  items.set(recordKey, marshall(record, { removeUndefinedValues: true }));
  return {};
}

function rowMatches(
  row: Record<string, unknown>,
  condition: string,
  values: Record<string, AttributeValue>,
): boolean {
  if ('deletedAt' in row) return false;
  if (
    condition.includes('attribute_not_exists(subscriptionStatus)') &&
    row.subscriptionStatus !== undefined
  )
    return false;
  if (
    condition.includes('subscriptionStatus = :from') &&
    row.subscriptionStatus !== values[':from']?.S
  )
    return false;
  if (
    condition.includes('attribute_not_exists(subscriptionId)') &&
    row.subscriptionId !== undefined
  )
    return false;
  if (
    condition.includes('subscriptionId = :seenSubscriptionId') &&
    row.subscriptionId !== values[':seenSubscriptionId']?.S
  ) {
    return false;
  }
  if (condition.includes('attribute_not_exists(billingMode)') && row.billingMode !== undefined)
    return false;
  if (
    condition.includes('billingMode = :seenBillingMode') &&
    row.billingMode !== values[':seenBillingMode']?.S
  ) {
    return false;
  }
  return row.stripeCustomerId === values[':stripeCustomerId']?.S;
}

function canceled(reasons: { Code: string }[]): TransactionCanceledException {
  return new TransactionCanceledException({
    message: 'cancelled',
    $metadata: {},
    CancellationReasons: reasons,
  });
}

function stripeFor(
  subscriptions: Map<string, Stripe.Subscription>,
  calls: World['calls'],
  state: () => World,
): ConversionStripe {
  const note = (name: string, args: unknown[]) => calls.push({ name, args });
  return {
    customers: {
      retrieve: async () => state().customer,
      update: async (id, params) => {
        note('customers.update', [id, params]);
        if (params.email) state().customer.email = params.email;
        if (params.metadata)
          state().customer.metadata = { ...state().customer.metadata, ...params.metadata };
        if (state().failCardUpdateOnce && params.invoice_settings?.default_payment_method) {
          state().failCardUpdateOnce = false;
          throw new Error('card update failed');
        }
        if (params.invoice_settings?.default_payment_method) {
          state().customer.invoice_settings.default_payment_method =
            params.invoice_settings.default_payment_method;
        }
        if (state().failEmailOnce && params.email) {
          state().failEmailOnce = false;
          throw new Error('email failed');
        }
        return state().customer;
      },
      listTaxIds: async (id, params) => {
        note('customers.listTaxIds', [id, params]);
        return { data: [], has_more: false };
      },
      createTaxId: async (id, params) => {
        note('customers.createTaxId', [id, params]);
        return {};
      },
    },
    subscriptions: {
      retrieve: async (id, params) => {
        const found = subscriptions.get(id) ?? missing(id);
        return presentSubscription(found, params?.expand);
      },
      list: async () => ({ data: [...subscriptions.values()], has_more: false }),
      create: async (params, options) => {
        note('subscriptions.create', [params, options]);
        const interval = state().feeInterval;
        const requested = (params as { items?: { price?: string }[] }).items ?? [];
        const fee = licensed();
        if (fee.price) {
          fee.price = {
            ...fee.price,
            id: requested[0]?.price ?? 'price_fee',
            unit_amount: state().feeAmount,
            recurring: {
              ...fee.price.recurring,
              interval,
              interval_count: 1,
              usage_type: 'licensed',
            } as Stripe.Price.Recurring,
          };
        }
        const meter = metered();
        const catalog = state().listedOverage;
        if (meter.price) {
          meter.price = {
            ...meter.price,
            ...(catalog
              ? {
                  currency: catalog.currency,
                  unit_amount: catalog.unit_amount,
                  billing_scheme: catalog.billing_scheme,
                  tiers_mode: catalog.tiers_mode,
                  tiers: catalog.tiers,
                  recurring: {
                    ...meter.price.recurring,
                    ...catalog.recurring,
                    interval_count: catalog.recurring?.interval_count ?? 1,
                  },
                }
              : {}),
            id: requested[1]?.price ?? catalog?.id ?? 'price_overage',
          } as Stripe.Price;
        }
        const anchor = (params as { billing_cycle_anchor?: number }).billing_cycle_anchor;
        if (typeof anchor === 'number') {
          const limit = new Date(state().deps.now);
          limit.setUTCMonth(limit.getUTCMonth() + 1);
          if (anchor > Math.floor(limit.getTime() / 1000)) {
            throw Object.assign(
              new Error('billing_cycle_anchor is past the next natural billing date'),
              {
                type: 'StripeInvalidRequestError',
              },
            );
          }
        }
        const created = subscription('sub_new', {
          metadata: params.metadata as Stripe.Metadata,
          collection_method: params.collection_method as Stripe.Subscription.CollectionMethod,
          days_until_due: params.days_until_due as number | null,
          cancel_at: (params.cancel_at as number | undefined) ?? null,
          automatic_tax: params.automatic_tax as Stripe.Subscription.AutomaticTax,
          ...(typeof anchor === 'number' ? { billing_cycle_anchor: anchor } : {}),
          items: { data: [fee, meter], has_more: false },
        });
        subscriptions.set(created.id, created);
        return created;
      },
      update: async (id, params) => {
        note('subscriptions.update', [id, params]);
        const current = subscriptions.get(id) ?? missing(id);
        const record = params as {
          metadata?: Stripe.Metadata;
          collection_method?: Stripe.Subscription.CollectionMethod;
          days_until_due?: number;
          automatic_tax?: Stripe.Subscription.AutomaticTax;
        };
        if (record.metadata) current.metadata = { ...current.metadata, ...record.metadata };
        if (record.collection_method) current.collection_method = record.collection_method;
        if (record.days_until_due !== undefined) current.days_until_due = record.days_until_due;
        if (record.automatic_tax) current.automatic_tax = record.automatic_tax;
        return current;
      },
      cancel: async (id, params) => {
        note('subscriptions.cancel', [id, params]);
        const current = subscriptions.get(id) ?? missing(id);
        current.status = 'canceled';
        return current;
      },
    },
    subscriptionItems: {
      list: async (params) => {
        const query = params as { subscription?: string; expand?: string[] };
        const current = query.subscription ? subscriptions.get(query.subscription) : undefined;
        const showTiers = query.expand?.includes('data.price.tiers') === true;
        const data = (current?.items?.data ?? [licensed(), metered()]).map((item) =>
          showTiers ? item : hidePriceTiers(item),
        );
        if (state().emptyItemsPage && showTiers) {
          state().itemsListCount += 1;
          if (state().itemsListCount > 1) {
            const continued = 'starting_after' in (params as object);
            if (continued) {
              state().emptyItemsPage = false;
              return { data: [], has_more: false };
            }
            return { data: data.slice(0, 1), has_more: true };
          }
        }
        return { data, has_more: false };
      },
    },
    invoices: {
      list: async (params) => {
        note('invoices.list', [params]);
        const query = params as { status?: string; subscription?: string };
        return {
          data: state().invoices.filter((invoice) => {
            if (
              state().omitInvoiceOnce &&
              invoice.id === state().omitInvoiceOnce &&
              (!query.status || invoice.status === query.status)
            ) {
              state().omitInvoiceOnce = undefined;
              return false;
            }
            if (query.status && invoice.status !== query.status) return false;
            const subscription = (invoice as { subscription?: string }).subscription;
            if (
              query.subscription &&
              subscription !== undefined &&
              subscription !== query.subscription
            ) {
              return false;
            }
            return true;
          }),
          has_more: false,
        };
      },
      retrieve: async (id, params) => {
        if (state().failInvoiceRetrieveOnce) {
          state().failInvoiceRetrieveOnce = false;
          throw new Error('invoice retrieve failed');
        }
        const found = state().invoices.find((invoice) => invoice.id === id) ?? draftInvoice(id);
        return presentPayments(found, params?.expand, state);
      },
      listLineItems: async (id) => ({
        data: state().extraLines.get(id) ?? [],
        has_more: false,
      }),
      create: async (params, options) => {
        note('invoices.create', [params, options]);
        const metadata = (params as { metadata?: Stripe.Metadata }).metadata;
        const existing = state().invoices.find(
          (invoice) =>
            invoice.metadata?.filone_conversion_id === metadata?.filone_conversion_id &&
            metadata?.filone_invoice_role === 'first',
        );
        if (existing) return existing;
        const invoice = {
          ...draftInvoice('in_stub'),
          metadata,
          customer: (params as { customer?: string }).customer,
          subscription: (params as { subscription?: string }).subscription,
        } as Stripe.Invoice;
        state().invoices.push(invoice);
        return invoice;
      },
      update: async (id, params) => {
        note('invoices.update', [id, params]);
        const found = state().invoices.find((invoice) => invoice.id === id);
        if (found) {
          if (params.auto_advance !== undefined) found.auto_advance = params.auto_advance;
          if (params.metadata) found.metadata = { ...found.metadata, ...params.metadata };
        }
        return (found ?? draftInvoice(id)) as Stripe.Invoice;
      },
      finalizeInvoice: async (id, params) => {
        note('invoices.finalizeInvoice', [id, params]);
        const found = state().invoices.find((invoice) => invoice.id === id);
        if (state().setDueDateOnFinalize && found) {
          found.due_date = Math.floor(Date.parse('2027-01-21T00:00:00.000Z') / 1000);
        }
        if (found && (found.amount_due ?? 0) === 0 && (found.total ?? 0) === 0) {
          found.status = 'paid';
          found.amount_paid = 0;
          found.amount_remaining = 0;
          if (!found.payments) {
            found.payments = { data: [], has_more: false } as unknown as Stripe.Invoice['payments'];
          }
          return found;
        }
        if (found) found.status = 'open';
        return { ...(found ?? draftInvoice(id)), status: 'open' } as Stripe.Invoice;
      },
      sendInvoice: async (id, options) => {
        note('invoices.sendInvoice', [id, options]);
        state().sentInvoiceIds.add(id);
        const found = state().invoices.find((invoice) => invoice.id === id);
        return { ...(found ?? draftInvoice(id)), status: 'open' } as Stripe.Invoice;
      },
      pay: async (id, params, options) => {
        note('invoices.pay', [id, params, options]);
        if (state().failPayOnce) {
          state().failPayOnce = false;
          throw Object.assign(new Error('declined'), { type: 'card_error', code: 'card_declined' });
        }
        const found = state().invoices.find((invoice) => invoice.id === id);
        const method = params?.payment_method;
        const amount = found?.amount_due ?? 0;
        const intentId = `pi_${id}`;
        state().paymentIntents.set(intentId, {
          id: intentId,
          status: 'succeeded',
          amount_received: amount,
          payment_method: typeof method === 'string' ? method : null,
        });
        if (found) {
          found.status = 'paid';
          found.amount_paid = amount;
          found.default_payment_method = null;
          found.amount_remaining = 0;
          found.payments = {
            data: [
              {
                id: `py_${id}`,
                status: 'paid',
                amount_paid: amount,
                payment: { payment_intent: intentId },
              },
            ],
            has_more: false,
          } as unknown as Stripe.Invoice['payments'];
        }
        return {
          ...(found ?? draftInvoice(id)),
          status: 'paid',
          amount_remaining: 0,
        } as Stripe.Invoice;
      },
      listPayments: async (id, params) => {
        const page = state().paymentPages.get(`${id}:${params?.starting_after ?? ''}`) ?? [];
        return { data: page, has_more: false };
      },
    },
    invoiceItems: {
      create: async (params, options) => {
        note('invoiceItems.create', [params, options]);
        const invoiceId = (params as { invoice?: string }).invoice;
        const itemId = `ii_${invoiceId ?? 'stub'}`;
        const key = options?.idempotencyKey;
        if (key && state().idempotency.has(key)) return { id: itemId };
        if (state().failItemOnce) {
          state().failItemOnce = false;
          throw new Error('item failed');
        }
        const onFeeItem = state().onFeeItem;
        if (onFeeItem) await onFeeItem();
        if (key) state().idempotency.add(key);
        const invoice = state().invoices.find((item) => item.id === invoiceId);
        if (invoice) {
          const period = (params as { period?: { start: number; end: number } }).period;
          const line = {
            id: `il_${invoice.lines?.data.length ?? 0}`,
            description: (params as { description?: string }).description ?? '',
            amount: (params as { amount?: number }).amount ?? 0,
            metadata: (params as { metadata?: Stripe.Metadata }).metadata,
            currency: (params as { currency?: string }).currency ?? 'usd',
            ...(period ? { period } : {}),
            parent: {
              type: 'invoice_item_details',
              invoice_item_details: {
                invoice_item: itemId,
                proration: false,
                proration_details: null,
                subscription: null,
              },
              subscription_item_details: null,
            },
          };
          const lines = [...(invoice.lines?.data ?? []), line];
          invoice.lines = { data: lines, has_more: false } as Stripe.Invoice['lines'];
          invoice.amount_due = lines.reduce((sum, item) => sum + (item.amount ?? 0), 0);
          invoice.total = invoice.amount_due;
          invoice.currency = (params as { currency?: string }).currency ?? invoice.currency;
        }
        return { id: itemId };
      },
    },
    prices: {
      list: async (params) => {
        const data =
          state().priceList.length > 0
            ? state().priceList.filter((price) =>
                params.lookup_keys.includes(price.lookup_key ?? ''),
              )
            : params.lookup_keys.map(synthesizePrice);
        const fee = data.find((price) => price.recurring?.usage_type === 'licensed');
        const overage = data.find((price) => price.recurring?.usage_type === 'metered');
        const interval = fee?.recurring?.interval;
        if (interval === 'year' || interval === 'month') state().feeInterval = interval;
        if (typeof fee?.unit_amount === 'number') state().feeAmount = fee.unit_amount;
        if (overage) state().listedOverage = overage;
        return { data, has_more: false };
      },
    },
    charges: {
      retrieve: async (id: string) =>
        state().charges.get(id) ?? {
          id,
          status: 'succeeded',
          amount_captured: 0,
          payment_method: null,
        },
    },
    paymentIntents: {
      retrieve: async (id: string) =>
        state().paymentIntents.get(id) ?? {
          id,
          status: 'requires_payment_method',
          amount_received: 0,
          payment_method: null,
        },
    },
    paymentMethods: {
      retrieve: async (id) => {
        note('paymentMethods.retrieve', [id]);
        if (id === 'pm_expired') {
          return { id, type: 'card', customer: CUSTOMER, card: { exp_month: 1, exp_year: 2020 } };
        }
        if (id === 'pm_other_customer') {
          return {
            id,
            type: 'card',
            customer: 'cus_other',
            card: { exp_month: 12, exp_year: 2030 },
          };
        }
        return { id, type: 'card', customer: CUSTOMER, card: { exp_month: 12, exp_year: 2030 } };
      },
    },
    events: {
      list: async (params) => {
        note('events.list', [params]);
        if (state().eventsUnreadable) throw new Error('events unavailable');
        const pages = state().eventPages;
        if (pages) {
          const page = pages[state().eventPageIndex] ?? { data: [], has_more: false };
          state().eventPageIndex += 1;
          return page;
        }
        const gte = params.created?.gte;
        const created = Math.floor(NOW.getTime() / 1000);
        return {
          data: [...state().sentInvoiceIds]
            .map((id) => ({
              id: `evt_${id}`,
              type: 'invoice.sent',
              created,
              data: { object: { id } },
            }))
            .filter((event) => gte === undefined || event.created >= gte),
          has_more: false,
        };
      },
    },
    billing: {
      meters: {
        retrieve: async () =>
          ({ id: METER, event_name: METER_EVENT, status: 'active' }) as Stripe.Billing.Meter,
        list: async () => ({
          data: [{ id: METER, event_name: METER_EVENT, status: 'active' }],
          has_more: false,
        }),
      },
    },
  };
}

function synthesizePrice(key: string) {
  if (key.startsWith('filone_contract_fee_')) {
    const [currency, interval, amount] = key.slice('filone_contract_fee_'.length).split('_');
    return {
      id: 'price_fee',
      active: true,
      lookup_key: key,
      currency,
      unit_amount: Number(amount),
      recurring: { interval, usage_type: 'licensed' as const },
    };
  }
  const parts = key.slice('filone_contract_overage_'.length).split('_');
  const currency = parts[0];
  const cap = parts.at(-1)?.replaceAll('p', '.');
  const rate = parts.at(-2) ?? '0';
  const meterId = parts.slice(1, -2).join('_');
  if (rate === '0') {
    return {
      id: 'price_overage',
      active: true,
      lookup_key: key,
      currency,
      unit_amount: 0,
      recurring: { interval: 'month', usage_type: 'metered' as const, meter: meterId },
    };
  }
  return {
    id: 'price_overage',
    active: true,
    lookup_key: key,
    currency,
    billing_scheme: 'tiered',
    tiers_mode: 'graduated',
    recurring: { interval: 'month', usage_type: 'metered' as const, meter: meterId },
    tiers: [
      { up_to: includedUnits(cap ?? '0'), unit_amount: 0, flat_amount: 0 },
      { up_to: null, unit_amount_decimal: overageUnitAmount(rate), flat_amount: 0 },
    ],
  };
}

function subscription(id: string, overrides: Record<string, unknown> = {}): Stripe.Subscription {
  return {
    id,
    status: 'active',
    customer: CUSTOMER,
    collection_method: 'charge_automatically',
    days_until_due: null,
    cancel_at: null,
    cancel_at_period_end: false,
    trial_end: null,
    automatic_tax: { enabled: false },
    currency: 'usd',
    billing_cycle_anchor: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
    billing_mode: { type: 'flexible' },
    metadata: {},
    items: { data: [licensed(), metered()], has_more: false },
    ...overrides,
  } as Stripe.Subscription;
}

function presentSubscription(
  subscription: Stripe.Subscription,
  expand: string[] | undefined,
): Stripe.Subscription {
  if (expand?.includes('items.data.price.tiers')) return subscription;
  const data = subscription.items?.data;
  if (!data) return subscription;
  return {
    ...subscription,
    items: { ...subscription.items, data: data.map((item) => hidePriceTiers(item)) },
  };
}

function hidePriceTiers(item: Stripe.SubscriptionItem): Stripe.SubscriptionItem {
  if (!item.price?.tiers) return item;
  const price = { ...item.price };
  delete price.tiers;
  return { ...item, price };
}

function presentPayments(
  invoice: Stripe.Invoice,
  expand: string[] | undefined,
  state: () => World,
): Stripe.Invoice {
  if (!expand?.some((item) => item.includes('payment_intent') || item.includes('charge'))) {
    const hidden = { ...invoice };
    delete (hidden as { payments?: unknown }).payments;
    return hidden;
  }
  const payments = invoice.payments?.data;
  if (!payments) return invoice;
  const data = payments.map((entry) => {
    const payment = (entry as { payment?: { payment_intent?: unknown; charge?: unknown } }).payment;
    const intent = payment?.payment_intent;
    if (typeof intent !== 'string') return entry;
    const full = state().paymentIntents.get(intent);
    if (!full) return entry;
    return { ...entry, payment: { ...payment, payment_intent: full } };
  });
  return { ...invoice, payments: { ...invoice.payments, data } } as Stripe.Invoice;
}

function fullPeriodRequest() {
  return request({
    terms: {
      ...request().terms,
      contractStartDate: '2026-12-01',
      contractEndDate: '2027-12-01',
    },
  });
}

function foreignCoveringInvoice(
  id: string,
  status: Stripe.Invoice.Status,
  start: number,
  end: number,
): Stripe.Invoice {
  return {
    ...draftInvoice(id),
    status,
    customer: CUSTOMER,
    auto_advance: true,
    metadata: { filone_conversion_id: 'cc_other' },
    parent: { subscription_details: { subscription: { id: 'sub_new' } } },
    amount_due: 0,
    amount_paid: 120000,
    total: 120000,
    lines: {
      data: [
        {
          id: `il_${id}`,
          amount: 120000,
          description: 'other fee',
          period: { start, end },
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function feeDraft(
  id: string,
  subscriptionId: string,
  period: { start: number; end: number } | undefined,
  line: Record<string, unknown>,
): Stripe.Invoice {
  return {
    ...draftInvoice(id),
    customer: CUSTOMER,
    subscription: subscriptionId,
    parent: { subscription_details: { subscription: subscriptionId } },
    auto_advance: true,
    amount_due: 100,
    total: 100,
    lines: {
      data: [
        {
          id: `il_${id}`,
          amount: 100,
          description: 'fee',
          ...(period ? { period } : {}),
          ...line,
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function cycleDraftForCreate(start: number, end: number, amount: number): Stripe.Invoice {
  return {
    ...draftInvoice('in_cycle_sub_new'),
    customer: CUSTOMER,
    subscription: 'sub_new',
    billing_reason: 'subscription_cycle',
    auto_advance: true,
    amount_due: amount,
    total: amount,
    currency: 'usd',
    parent: { subscription_details: { subscription: 'sub_new' } },
    lines: {
      data: [
        {
          id: 'il_cycle_fee',
          amount,
          description: 'Contract fee',
          period: { start, end },
          pricing: { price_details: { price: 'price_fee' } },
          parent: { subscription_item_details: { subscription_item: 'si_base' } },
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function fiveHundredRequest() {
  return request({
    terms: { ...request().terms, amountCents: '50000', contractStartDate: '2027-01-01' },
  });
}

function creditedCycle(creditCents: number, due: number): Stripe.Invoice {
  const start = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
  const end = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
  const cycle = cycleDraftForCreate(start, end, 50000);
  const lines = cycle.lines?.data;
  if (!lines) throw new Error('missing cycle lines');
  lines.push({
    id: 'il_credit',
    amount: -creditCents,
    description: 'credit',
  } as Stripe.InvoiceLineItem);
  cycle.amount_due = due;
  cycle.total = due;
  return cycle;
}

async function holdCreditedCycle(creditCents: number, due: number) {
  const env = world();
  env.deps.now = new Date('2027-01-01T14:00:00.000Z');
  const preview = await previewContractConversion(fiveHundredRequest(), env.deps);
  const applied = await applyContractConversion(applyOf(preview), env.deps);
  if (!applied.ok) throw new Error('apply failed');
  env.deps.now = new Date('2027-01-01T15:00:00.000Z');
  const cycle = creditedCycle(creditCents, due);
  env.invoices.push(cycle);
  const result = await holdContractInvoice(
    {
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      invoiceId: 'in_cycle_sub_new',
    },
    env.deps,
  );
  return { env, preview, result, invoice: cycle };
}

function isDraftQuery(params: unknown): boolean {
  return (
    typeof params === 'object' &&
    params !== null &&
    'status' in params &&
    (params as { status?: string }).status === 'draft'
  );
}

function draftInvoice(id: string): Stripe.Invoice {
  return {
    id,
    status: 'draft',
    amount_due: 65806,
    total: 65806,
    currency: 'usd',
    due_date: null,
    lines: { data: [], has_more: false },
    auto_advance: false,
  } as unknown as Stripe.Invoice;
}

function missing(id: string): never {
  throw Object.assign(new Error(`missing ${id}`), { code: 'resource_missing' });
}

function itemKey(pk: string | undefined, sk: string | undefined): string {
  return `${pk}|${sk}`;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    orgId: ORG,
    mode: 'create' as const,
    requester: { id: 'requester-1' },
    terms: {
      amountCents: '120000',
      currency: 'usd',
      billingCadence: 'monthly',
      contractStartDate: '2026-12-15',
      contractEndDate: '2028-01-01',
      autoRenew: true,
      proration: 'create_prorations',
      overageEnabled: false,
      overageCentsPerTbMonth: null,
      collectionMethod: 'charge_automatically',
      stripeSubscriptionId: null,
      daysUntilDue: null,
      stopDate: null,
      orderFormUrl: 'https://example.com/order',
    },
    billingEmail: null,
    taxId: null,
    capTb: '10',
    feeKind: 'flat',
    feeTiming: 'advance',
    ...overrides,
  };
}

function applyOf(
  preview: { backendConversionId: string; backendPreviewHash: string },
  attempt = 1,
) {
  return {
    orgId: ORG,
    backendConversionId: preview.backendConversionId,
    backendPreviewHash: preview.backendPreviewHash,
    requester: { id: 'requester-1' },
    approver: { id: 'approver-1' },
    attempt,
  };
}

beforeEach(() => {
  ddb.reset();
});

describe('preview', () => {
  it('stores a hash and writes nothing to the billing row, tenants, or Stripe', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);

    expect(preview).toMatchObject({
      ok: true,
      backendConversionId: 'cc_any',
      heldForCard: false,
      cardSetupUrl: null,
      billingMode: 6,
      anchorAt: '2027-01-01T15:00:00.000Z',
      stubFeeCents: '65806',
      overageCentsPerTbMonth: '0',
      cardOnFile: true,
    });
    expect(preview.backendPreviewHash).toMatch(/^[0-9a-f]{64}$/);
    expect(env.row().billingMode).toBeUndefined();
    expect(env.calls.map((call) => call.name)).toStrictEqual(['invoices.list']);
  });

  it('changes the hash when an open invoice changes', async () => {
    const env = world({ status: 'past_due' });
    env.invoices.push({
      id: 'in_open',
      status: 'open',
      amount_remaining: 2500,
      currency: 'usd',
      due_date: null,
    } as Stripe.Invoice);
    const first = await previewContractConversion(request(), env.deps);
    expect(first.openInvoices).toStrictEqual([
      { id: 'in_open', amount: 2500, currency: 'usd', status: 'open', dueDate: null },
    ]);
    env.invoices[0] = { ...env.invoices[0], amount_remaining: 100 } as Stripe.Invoice;
    const second = await previewContractConversion(request(), env.deps);
    expect(second.backendPreviewHash).not.toBe(first.backendPreviewHash);
    expect(second.backendConversionId).toBe(first.backendConversionId);
  });
});

describe('apply guards', () => {
  it('refuses while the switch is off and writes nothing', async () => {
    const env = world({ applyEnabled: false });
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'apply_disabled' }),
    );
    expect(env.calls.map((call) => call.name)).toStrictEqual(['invoices.list']);
    expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Active);
  });

  it.each([
    ['approver_is_requester', { approver: { id: 'requester-1' } }],
    ['approver_not_allowed', { approver: { id: 'someone-else' } }],
  ] as const)('refuses %s before any write', async (code, override) => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await expect(
      applyContractConversion({ ...applyOf(preview), ...override }, env.deps),
    ).rejects.toThrow(expect.objectContaining({ code }));
    expect(env.row().billingMode).toBeUndefined();
  });

  it('refuses requester_not_allowed when the stored requester is off the allowlist', async () => {
    const env = world({ allowlist: ['approver-1'] });
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'requester_not_allowed' }),
    );
    expect(env.row().billingMode).toBeUndefined();
  });

  it('refuses a hash that is not the stored preview', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await expect(
      applyContractConversion(
        { ...applyOf(preview), backendPreviewHash: 'a'.repeat(64) },
        env.deps,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'preview_hash_mismatch' }));
  });

  it('refuses an expired preview', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.now = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'preview_expired' }),
    );
  });

  it('refuses when the billing row drifts after the preview', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const stored = env.row();
    stored.subscriptionStatus = SubscriptionStatus.PastDue;
    // The row lives in the world's map, which the fake reads. Replace it through a put the fake stores.
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({ ...stored, pk: `ORG#${ORG}`, sk: 'SUBSCRIPTION' }),
      }),
    );
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'preview_drift' }),
    );
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });
});

describe('create mode', () => {
  it('creates a new subscription, marks the row a contract before tagging, and closes out the old plan', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);

    expect(applied).toMatchObject({
      ok: true,
      attempt: 1,
      stripeSubscriptionId: 'sub_new',
      wouldMeter: true,
      heldForCard: false,
    });
    expect(env.row()).toMatchObject({
      subscriptionStatus: SubscriptionStatus.Manual,
      billingMode: BillingMode.Contract,
      subscriptionId: 'sub_new',
    });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      customer: CUSTOMER,
      proration_behavior: 'none',
      billing_cycle_anchor: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      billing_mode: { type: 'flexible' },
      automatic_tax: { enabled: false },
      collection_method: 'charge_automatically',
      metadata: { filone_conversion_id: 'cc_any', orgId: ORG },
    });
    expect(created?.args[0]).not.toHaveProperty('metadata.billing_mode');
    const tagIndex = env.calls.findIndex(
      (call) => call.name === 'subscriptions.update' && metadataMode(call) === 'contract',
    );
    expect(tagIndex).toBeGreaterThan(-1);
    expect(env.calls[tagIndex]?.args[0]).toBe('sub_new');
    expect(
      env.calls.filter((call) => call.name === 'subscriptions.update' && call.args[0] === OLD),
    ).toStrictEqual([]);
    expect(env.calls).toContainEqual({
      name: 'subscriptions.cancel',
      args: [OLD, { invoice_now: true, prorate: false }],
    });
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.create',
        args: expect.arrayContaining([expect.objectContaining({ auto_advance: false })]),
      }),
    );
  });

  it('cancels an old trial with no invoice and no proration', async () => {
    const env = world({ status: 'trialing' });
    const preview = await previewContractConversion(request(), env.deps);
    expect(preview.closeOut).toMatchObject({ action: 'cancel_trial', subscriptionId: OLD });
    await applyContractConversion(applyOf(preview), env.deps);
    expect(env.calls).toContainEqual({
      name: 'subscriptions.cancel',
      args: [OLD, { invoice_now: false, prorate: false }],
    });
  });

  it.each(['incomplete', 'incomplete_expired', 'paused'] as const)(
    'refuses a %s subscription',
    async (status) => {
      const env = world({ status });
      await expect(previewContractConversion(request(), env.deps)).rejects.toThrow(
        expect.objectContaining({ code: 'subscription_not_convertible' }),
      );
      expect(env.calls).toStrictEqual([]);
    },
  );

  it('lists open invoices for an unpaid subscription and does not void them', async () => {
    const env = world({ status: 'unpaid' });
    env.invoices.push({
      id: 'in_due',
      status: 'open',
      amount_remaining: 900,
      currency: 'usd',
      due_date: 1_767_225_600,
    } as Stripe.Invoice);
    const preview = await previewContractConversion(request(), env.deps);
    expect(preview.openInvoices).toMatchObject([{ id: 'in_due', amount: 900, status: 'open' }]);
    const source = readFileSync(new URL('./contract-conversion-steps.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('voidInvoice');
    expect(source).not.toContain('markUncollectible');
    expect(source).not.toContain('invoices.del');
  });
});

describe('card, email, and tax', () => {
  it('holds a card contract with no default card and refuses apply', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    expect(preview).toMatchObject({
      ok: true,
      heldForCard: true,
      cardSetupUrl: null,
      cardOnFile: false,
    });
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_required' }),
    );
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('refuses a card contract before any write while the first-invoice hold is unproven', async () => {
    const env = world({ cardConversionEnabled: false });
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_conversion_unproven' }),
    );
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('still applies an emailed invoice while card conversions are off', async () => {
    const env = world({ card: null, cardConversionEnabled: false });
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
  });

  it('applies once the live default card is the one this conversion saved', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status).toMatchObject({ cardReady: true, heldForCard: false });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
  });

  it('refuses apply when the saved card is expired or owned by someone else', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_expired');
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_required' }),
    );
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);

    await rememberSavedCard(env, preview.backendConversionId, 'pm_other_customer');
    await expect(applyContractConversion(applyOf(preview, 1), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_required' }),
    );
  });

  it('keeps a saved card off the customer default until the old subscription is closed', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).not.toHaveProperty('default_payment_method');
    const cancelAt = env.calls.findIndex((call) => call.name === 'subscriptions.cancel');
    const defaultAt = env.calls.findIndex(
      (call) =>
        call.name === 'customers.update' &&
        JSON.stringify(call.args[1]).includes('default_payment_method'),
    );
    expect(cancelAt).toBeGreaterThan(-1);
    expect(defaultAt).toBeGreaterThan(cancelAt);
  });

  it('retries a held-for-card apply after the saved card is the live default', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.deps.failAtStep = 'reassert_tenants';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'reassert_tenants' });
    expect(env.customer.invoice_settings.default_payment_method).toBe('pm_saved');
    env.deps.failAtStep = undefined;
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
  });

  it('refuses apply when a card appears that this conversion did not save', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    env.customer.invoice_settings.default_payment_method = 'pm_other';
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_changed' }),
    );
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('leaves the preview hash unchanged when it mints a card setup link', async () => {
    const env = world({ card: null });
    const without = await previewContractConversion(request(), env.deps);
    env.deps.cardSetupTokenSecret = 'test-card-setup-token-key';
    env.deps.cardSetupBaseUrl = 'https://console.test.invalid';
    const withLink = await previewContractConversion(request(), env.deps);
    expect(withLink.backendPreviewHash).toBe(without.backendPreviewHash);
    expect(withLink.cardSetupUrl).toContain('/api/billing/contract-card-setup?token=');
    expect(withLink).toMatchObject({ heldForCard: true, cardReady: false });
  });

  it('changes the customer email only when the approved preview showed that change', async () => {
    const env = world({ email: 'old@example.com' });
    const shown = await previewContractConversion(
      request({ billingEmail: 'ap@example.com' }),
      env.deps,
    );
    expect(shown.customerChanges.email).toStrictEqual({
      from: 'old@example.com',
      to: 'ap@example.com',
    });
    await applyContractConversion(applyOf(shown), env.deps);
    expect(env.calls).toContainEqual({
      name: 'customers.update',
      args: [CUSTOMER, { email: 'ap@example.com' }],
    });
  });

  it('does not change the customer email when the preview showed no email change', async () => {
    const env = world({ email: 'old@example.com' });
    const preview = await previewContractConversion(
      request({ billingEmail: 'old@example.com' }),
      env.deps,
    );
    expect(preview.customerChanges.email).toBeNull();
    await applyContractConversion(applyOf(preview), env.deps);
    expect(
      env.calls.filter((call) => call.name === 'customers.update' && emailOf(call) !== undefined),
    ).toStrictEqual([]);
  });

  it('adopts a subscription that still has automatic tax on', async () => {
    const env = world({ handBuilt: { automatic_tax: { enabled: true } } });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    expect(preview.customerChanges.automaticTax).toStrictEqual({ from: true, to: false });
    env.deps.failAtStep = 'tag_subscription';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'tag_subscription' });
    expect(env.subscription('sub_handbuilt')?.automatic_tax).toMatchObject({ enabled: false });
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const open = await store.get(ORG, preview.backendConversionId);
    if (!open) throw new Error('missing conversion');
    open.completedSteps = open.completedSteps.filter((step) => step !== 'customer_updates');
    await store.save(open);
    env.deps.failAtStep = undefined;
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: true });
    expect(env.subscription('sub_handbuilt')?.automatic_tax).toMatchObject({ enabled: false });
  });

  it('turns automatic tax off only on the new subscription, as the preview showed', async () => {
    const env = world({ automaticTax: true });
    const preview = await previewContractConversion(request(), env.deps);
    expect(preview.customerChanges.automaticTax).toStrictEqual({ from: true, to: false });
    await applyContractConversion(applyOf(preview), env.deps);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({ automatic_tax: { enabled: false } });
    expect(
      env.calls.filter((call) => call.name === 'subscriptions.update' && call.args[0] === OLD),
    ).toStrictEqual([]);
  });
});

describe('failure, retry, and close', () => {
  it.each(CREATE_STEPS)(
    'a failure at %s reports the step and never tags Stripe before the row is a contract',
    async (step) => {
      const env = world();
      const preview = await previewContractConversion(request(), env.deps);
      env.deps.failAtStep = step;
      const failed = await applyContractConversion(applyOf(preview), env.deps);
      expect(failed).toMatchObject({ ok: false, code: 'step_failed', step, attempt: 1 });
      const tagged = env.calls.some(
        (call) =>
          (call.name === 'subscriptions.update' || call.name === 'customers.update') &&
          metadataMode(call) === 'contract',
      );
      if (tagged) expect(env.row().billingMode).toBe(BillingMode.Contract);
      const status = await statusContractConversion(
        { orgId: ORG, backendConversionId: preview.backendConversionId },
        env.deps,
      );
      expect(status).toMatchObject({
        attempt: 1,
        lastFailedStep: step,
        safeToClose: !status.anythingWritten,
      });
    },
  );

  it('replays a failed attempt and resumes the next attempt without a second subscription', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.failAtStep = undefined;
    const replay = await applyContractConversion(applyOf(preview, 1), env.deps);
    expect(replay).toMatchObject({ ok: false, attempt: 1, step: 'create_subscription' });
    const resumed = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(resumed).toMatchObject({ ok: true, attempt: 2, stripeSubscriptionId: 'sub_new' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toHaveLength(1);
  });

  it('does not create a second subscription when the record save fails and the same attempt is retried', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain', safeToClose: false });
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toHaveLength(1);
  });

  it('lets one of two concurrent applies run', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const [first, second] = await Promise.all([
      applyContractConversion(applyOf(preview), env.deps).catch((error: unknown) => error),
      applyContractConversion(applyOf(preview), env.deps).catch((error: unknown) => error),
    ]);
    const results = [first, second];
    const succeeded = results.filter((result) => isSuccess(result));
    const refused = results.filter((result) => result instanceof ContractConversionRefused);
    expect(succeeded).toHaveLength(1);
    expect(refused.map((error) => (error as ContractConversionRefused).code)).toStrictEqual([
      'conversion_in_progress',
    ]);
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toHaveLength(1);
  });

  it('closes a failed conversion only when nothing was written', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'validate';
    await applyContractConversion(applyOf(preview), env.deps);
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    const closed = await closeContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'requester-1' },
      },
      env.deps,
    );
    expect(closed).toStrictEqual({
      ok: true,
      action: 'close',
      state: 'closed',
      disposition: 'nothing_applied',
      attempt: 1,
    });
  });
});

describe('fixture, adopt, and the remaining decisions', () => {
  it('matches the shared preview, apply, and status fixture', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./contract-conversion-fixture.json', import.meta.url), 'utf8'),
    );
    const env = world();
    const preview = await dispatchContractConversion(fixture.preview.request, env.deps);
    expect(preview).toStrictEqual(fixture.preview.response);
    const applied = await dispatchContractConversion(fixture.apply.request, env.deps);
    expect(applied).toStrictEqual(fixture.apply.response);
    const status = await dispatchContractConversion(fixture.status.request, env.deps);
    expect(status).toStrictEqual(fixture.status.response);
  });

  it('links a hand-built subscription and refuses one whose collection method differs', async () => {
    const matching = world({ handBuilt: {} });
    const adopted = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      matching.deps,
    );
    const applied = await applyContractConversion(applyOf(adopted), matching.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_handbuilt' });
    expect(matching.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
    expect(
      matching.calls.filter(
        (call) => call.name === 'subscriptions.cancel' && call.args[0] === 'sub_handbuilt',
      ),
    ).toStrictEqual([]);
    expect(matching.row().subscriptionId).toBe('sub_handbuilt');

    const mismatched = world({ handBuilt: { collection_method: 'send_invoice' } });
    await expect(
      previewContractConversion(
        request({
          mode: 'adopt',
          terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
        }),
        mismatched.deps,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'adopt_shape_mismatch' }));
  });

  it('emails the final usage bill when the old plan has no card', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    expect(preview.closeOut).toMatchObject({ action: 'final_usage_bill', collection: 'email' });
    await applyContractConversion(applyOf(preview), env.deps);
    expect(env.calls).toContainEqual({
      name: 'subscriptions.update',
      args: [
        OLD,
        {
          collection_method: 'send_invoice',
          days_until_due: 30,
          metadata: { filone_closeout_by: preview.backendConversionId },
        },
      ],
    });
    expect(env.calls).toContainEqual({
      name: 'subscriptions.cancel',
      args: [OLD, { invoice_now: true, prorate: false }],
    });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      collection_method: 'send_invoice',
      days_until_due: 30,
    });
  });

  it('sets cancel_at only from the approved stop date', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, autoRenew: false, stopDate: '2027-06-01' } }),
      env.deps,
    );
    expect(preview.cancelAt).toBe('2027-06-01T15:00:00.000Z');
    await applyContractConversion(applyOf(preview), env.deps);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      cancel_at: Math.floor(Date.parse('2027-06-01T15:00:00.000Z') / 1000),
      metadata: {
        filone_approved_stop: String(Math.floor(Date.parse('2027-06-01T15:00:00.000Z') / 1000)),
      },
    });
  });

  it('holds one full-period fee when a monthly contract is created on the 1st before 8 AM Phoenix', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    expect(preview).toMatchObject({
      stubDays: 0,
      stubFeeCents: '0',
      firstInvoiceKind: 'full_period',
    });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.invoices).toHaveLength(0);
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toHaveLength(0);
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toHaveLength(0);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      billing_cycle_anchor: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      proration_behavior: 'none',
    });
    env.invoices.push(
      cycleDraftForCreate(
        Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
        120000,
      ),
    );
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    expect(env.invoices.filter((invoice) => invoice.auto_advance === false)).toHaveLength(1);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    expect(stored?.holdSnapshot).toMatchObject({
      invoiceId: 'in_cycle_sub_new',
      status: 'draft',
      autoAdvance: false,
      amountCents: '120000',
    });
  });

  it('does not alert when a later cycle invoice arrives after the first one is stored', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.invoices.push(
      cycleDraftForCreate(
        Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
        120000,
      ),
    );
    await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    const lists = env.calls.filter((call) => call.name === 'invoices.list').length;
    env.invoices.push({
      ...cycleDraftForCreate(
        Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
        120000,
      ),
      id: 'in_cycle_next',
    });
    const later = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_next',
      },
      env.deps,
    );
    expect(later).toMatchObject({ ok: true, held: false, invoiceId: 'in_cycle_next' });
    expect(later.alert).toBeUndefined();
    expect(env.calls.filter((call) => call.name === 'invoices.list')).toHaveLength(lists);
  });

  it('holds the real cycle when an unrelated draft is also open at 8 AM', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.omitInvoiceOnce = 'in_cycle_sub_new';
    env.invoices.push(
      cycleDraftForCreate(
        Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
        120000,
      ),
      {
        ...draftInvoice('in_other'),
        customer: CUSTOMER,
        subscription: 'sub_new',
        amount_due: 50,
        total: 50,
        billing_reason: 'manual',
        parent: { subscription_details: { subscription: 'sub_new' } },
        lines: {
          data: [
            {
              id: 'il_other',
              amount: 50,
              description: 'usage',
              period: { start: 1, end: 2 },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
    );
    const before = env.calls.length;
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: true,
      invoiceId: 'in_cycle_sub_new',
      alert: 'unrelated_draft in_other',
    });
    const draftLists = env.calls.slice(before).filter((call) => {
      if (call.name !== 'invoices.list') return false;
      const params = call.args[0] as { status?: string } | undefined;
      return params?.status === 'draft';
    });
    expect(draftLists.length).toBeGreaterThanOrEqual(2);
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
  });

  it('copies a tax id and prices mode 6 overage at zero', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        taxId: { type: 'eu_vat', value: 'DE123' },
        terms: { ...request().terms, overageEnabled: false, overageCentsPerTbMonth: null },
      }),
      env.deps,
    );
    expect(preview).toMatchObject({ billingMode: 6, overageCentsPerTbMonth: '0' });
    expect(preview.customerChanges.taxId).toStrictEqual({ type: 'eu_vat', value: 'DE123' });
    await applyContractConversion(applyOf(preview), env.deps);
    expect(env.calls).toContainEqual({
      name: 'customers.listTaxIds',
      args: [CUSTOMER, { limit: 100 }],
    });
    expect(env.calls).toContainEqual({
      name: 'customers.createTaxId',
      args: [CUSTOMER, { type: 'eu_vat', value: 'DE123' }],
    });
    expect(env.calls.filter((call) => call.name === 'prices.create')).toStrictEqual([]);
  });

  it('refuses a deleting org before any write', async () => {
    const env = world({ deleting: true });
    await expect(previewContractConversion(request(), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'org_deleting' }),
    );
    expect(env.calls).toStrictEqual([]);
  });

  it('finalizes the held first invoice on release and refuses when the switch is off', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.applyEnabled = false;
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'apply_disabled' }));
    env.deps.applyEnabled = true;
    const released = await releaseFirstInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, actor: { id: 'approver-1' } },
      env.deps,
    );
    expect(released).toStrictEqual({
      ok: true,
      action: 'release',
      invoiceId: 'in_stub',
      waitingForRelease: false,
    });
    expect(env.calls).toContainEqual({
      name: 'invoices.finalizeInvoice',
      args: ['in_stub', { auto_advance: false }],
    });
  });
});

describe('round 1 refusals', () => {
  it('previews and applies a mid-month overage contract with the full allowance', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, overageEnabled: true } }),
      env.deps,
    );
    expect(preview).toMatchObject({
      stubFeeCents: '65806',
      stubIncludedTb: '10',
      mode: 'create',
    });
    expect(preview.backendPreviewHash).toHaveLength(64);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      items: [{ price: 'price_fee' }, { price: 'price_overage' }],
    });
    expect(created?.args[0]).not.toHaveProperty('default_payment_method');
    expect(includedUnits(preview.stubIncludedTb)).toBe(includedUnits('10'));
    expect(includedUnits('5.483871')).not.toBe(includedUnits(preview.stubIncludedTb));
  });

  it('refuses proration none in create mode', async () => {
    const env = world();
    await expect(
      previewContractConversion(
        request({ terms: { ...request().terms, proration: 'none' } }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'proration_none_unsupported' });
  });

  it('refuses apply when a needed price was not created ahead of time', async () => {
    const env = world();
    env.priceList.push({ id: 'price_wrong', active: true, lookup_key: 'filone_other' });
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'price_missing',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('does not cancel an invoiced no-card contract on another subscription', async () => {
    const env = world({ billingMode: BillingMode.Contract, card: null, handBuilt: {} });
    await expect(
      previewContractConversion(
        request({
          mode: 'adopt',
          billingEmail: 'ap@example.com',
          terms: {
            ...request().terms,
            collectionMethod: 'send_invoice',
            daysUntilDue: 30,
            stripeSubscriptionId: 'sub_handbuilt',
          },
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'stored_subscription_unusable' });
    expect(
      env.calls.filter(
        (call) => call.name === 'subscriptions.cancel' || call.name === 'subscriptions.update',
      ),
    ).toStrictEqual([]);
  });

  it('previews an ended stored subscription and plans no close-out', async () => {
    const env = world({ status: 'canceled' });
    const preview = await previewContractConversion(request(), env.deps);
    expect(preview.closeOut).toStrictEqual({
      action: 'none',
      subscriptionId: null,
      collection: null,
    });
  });

  it('retries 25 hours after the manual row was written', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.failAtStep = undefined;
    env.deps.now = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: true, attempt: 2, stripeSubscriptionId: 'sub_new' });
  });

  it('refuses apply when the stored anchor has passed and the subscription was not created', async () => {
    const env = world();
    // Preview close enough to the anchor that the 24-hour window is still open
    // one second after the anchor, so the refusal is the anchor and not expiry.
    env.deps.now = new Date('2026-12-31T16:00:00.000Z');
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.now = new Date('2027-01-01T15:00:01.000Z');
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'anchor_passed',
    });
  });

  it('refuses an approver who is the requester or who did not request the preview', async () => {
    const env = world({
      allowlist: ['requester-1', 'requester-2'],
      approverAllowlist: ['approver-1'],
    });
    const preview = await previewContractConversion(request(), env.deps);
    await expect(
      applyContractConversion(
        { ...applyOf(preview), requester: { id: 'requester-2' }, approver: { id: 'approver-1' } },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'requester_mismatch' });
    await expect(
      applyContractConversion({ ...applyOf(preview), approver: { id: 'requester-1' } }, env.deps),
    ).rejects.toMatchObject({ code: 'approver_is_requester' });
  });

  it('skips cancel when a retry finds the old subscription already canceled', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'close_out_old';
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.failAtStep = undefined;
    const old = env.subscription(OLD);
    if (old) old.status = 'canceled';
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: true, attempt: 2 });
    expect(env.calls.filter((call) => call.name === 'subscriptions.cancel')).toStrictEqual([]);
  });

  it('does not record an open unpaid card invoice as released', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.pay = async (id) => {
      env.calls.push({ name: 'invoices.pay', args: [id] });
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_unpaid' });
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.firstInvoice?.waitingForRelease).toBe(true);
    expect(status.firstInvoice?.releasedBy).toBeUndefined();
  });

  it('records who released a paid card invoice and pays it with auto-advance held off', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'requester-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'approver_not_allowed' });
    const released = await releaseFirstInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, actor: { id: 'approver-1' } },
      env.deps,
    );
    expect(released).toMatchObject({ action: 'release', waitingForRelease: false });
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.update',
        args: ['in_stub', { auto_advance: false }],
      }),
    );
    expect(env.calls).toContainEqual({
      name: 'invoices.pay',
      args: [
        'in_stub',
        { payment_method: 'pm_any' },
        {
          idempotencyKey: expect.stringMatching(/^contract-invoice-pay-in_stub-rel_cc_any_\d+$/),
        },
      ],
    });
    env.deps.now = new Date(NOW.getTime() + 60_000);
    const again = await releaseFirstInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, actor: { id: 'approver-2' } },
      { ...env.deps, approverAllowlist: ['approver-1', 'approver-2'] },
    );
    expect(again).toMatchObject({ action: 'release', waitingForRelease: false });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toHaveLength(1);
    const after = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(after.firstInvoice).toMatchObject({
      releasedBy: 'approver-1',
      releasedAt: NOW.toISOString(),
    });
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.firstInvoice).toMatchObject({
      waitingForRelease: false,
      paymentStatus: 'paid',
      releasedBy: 'approver-1',
      releasedAt: NOW.toISOString(),
    });
    const audit = await env.deps.dynamo.send(
      new GetItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: auditKey('CONTRACT_AUDIT#cc_any#release#1#released'),
        }),
      }),
    );
    expect(unmarshall(audit.Item ?? {})).toMatchObject({
      kind: 'release',
      actorId: 'approver-1',
      at: NOW.toISOString(),
    });
  });

  it('sends an emailed invoice on retry when it was finalized but not sent', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    let sent = false;
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      if (!sent) {
        sent = true;
        throw new Error('stripe unavailable');
      }
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toThrow('stripe unavailable');
    const released = await releaseFirstInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, actor: { id: 'approver-1' } },
      env.deps,
    );
    expect(released).toMatchObject({ action: 'release', waitingForRelease: false });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(2);
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.update',
        args: ['in_stub', { auto_advance: false }],
      }),
    );
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.firstInvoice).toMatchObject({
      sentAt: NOW.toISOString(),
      releasedBy: 'approver-1',
    });
  });

  it('does not send again when an uncertain email is outside the idempotency window', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      throw new Error('stripe unavailable');
    };
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toThrow('stripe unavailable');
    env.deps.now = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(1);
  });

  it('holds only a draft invoice on this conversion and does not replace the first one', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const actor = { orgId: ORG, backendConversionId: preview.backendConversionId };
    env.invoices.push({
      ...draftInvoice('in_other_customer'),
      customer: 'cus_other',
      subscription: 'sub_new',
    } as Stripe.Invoice);
    const otherCustomer = await holdContractInvoice(
      { ...actor, invoiceId: 'in_other_customer' },
      env.deps,
    );
    expect(otherCustomer).toMatchObject({ ok: true, held: false, invoiceId: 'in_other_customer' });
    expect(otherCustomer.alert).toBeUndefined();
    env.invoices.push({
      ...draftInvoice('in_open_new'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
    } as Stripe.Invoice);
    const openLater = await holdContractInvoice({ ...actor, invoiceId: 'in_open_new' }, env.deps);
    expect(openLater).toMatchObject({ ok: true, held: false, invoiceId: 'in_open_new' });
    env.invoices.push({
      ...draftInvoice('in_other_conversion'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      metadata: { filone_conversion_id: 'cc_other' },
    } as Stripe.Invoice);
    const otherConversion = await holdContractInvoice(
      { ...actor, invoiceId: 'in_other_conversion' },
      env.deps,
    );
    expect(otherConversion).toMatchObject({
      ok: true,
      held: false,
      invoiceId: 'in_other_conversion',
    });
    expect(otherConversion.alert).toBeUndefined();
    env.invoices.push({
      ...draftInvoice('in_later'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      metadata: { filone_conversion_id: 'cc_any' },
    } as Stripe.Invoice);
    const later = await holdContractInvoice({ ...actor, invoiceId: 'in_later' }, env.deps);
    expect(later).toMatchObject({ ok: true, held: false, invoiceId: 'in_later' });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_later'),
    ).toStrictEqual([]);
    const status = await statusContractConversion(actor, env.deps);
    expect(status.firstInvoice?.id).toBe('in_stub');
    await markInvoiceReleased(env, preview.backendConversionId);
    const again = await holdContractInvoice({ ...actor, invoiceId: 'in_stub' }, env.deps);
    expect(again).toMatchObject({ ok: true, held: false, invoiceId: 'in_stub' });
    expect(again).not.toHaveProperty('alert');
  });

  it('conditions preview, lease, and record writes, and writes the audit before the row changes', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const previewPuts = ddb
      .commandCalls(TransactWriteItemsCommand)
      .flatMap((call) => call.args[0].input.TransactItems ?? [])
      .flatMap((item) => (item.Put ? [item.Put] : []));
    expect(previewPuts.map((input) => input.ConditionExpression)).toEqual(
      expect.arrayContaining([
        'attribute_not_exists(sk) OR (#state = :previewed AND version = :prior)',
        'attribute_not_exists(pk) OR conversionId = :id OR conversionId = :none OR attribute_not_exists(conversionId)',
      ]),
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const puts = ddb.commandCalls(PutItemCommand).map((call) => call.args[0].input);
    const intent = puts.find(
      (input) => input.Item?.sk?.S === 'CONTRACT_AUDIT#cc_any#intent#1#approved#intent-1-approved',
    );
    expect(intent?.ConditionExpression).toBe('attribute_not_exists(sk)');
    const ordered = ddb.calls();
    const intentAt = ordered.findIndex(
      (call) =>
        commandInput(call).Item?.sk?.S ===
        'CONTRACT_AUDIT#cc_any#intent#1#approved#intent-1-approved',
    );
    const manualAt = ordered.findIndex((call) => {
      const update = commandInput(call).TransactItems?.[1]?.Update;
      return update?.ExpressionAttributeValues?.[':to']?.S === SubscriptionStatus.Manual;
    });
    expect(intentAt).toBeGreaterThan(-1);
    expect(manualAt).toBeGreaterThan(intentAt);
    const saves = ddb
      .commandCalls(UpdateItemCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.ConditionExpression === '#version = :seen');
    expect(saves.length).toBeGreaterThan(0);
    const claim = ddb
      .commandCalls(TransactWriteItemsCommand)
      .flatMap((call) => call.args[0].input.TransactItems ?? [])
      .find((item) => item.Update?.UpdateExpression?.includes('applyExpiresAt'));
    expect(claim?.Update?.ConditionExpression).toContain('#state = :previewed');
    expect(claim?.Update?.ConditionExpression).toContain('version = :version');
    expect(claim?.Update?.ConditionExpression).toContain('previewHash = :hash');
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'subscriptions.update',
        args: [
          'sub_new',
          expect.objectContaining({
            metadata: expect.objectContaining({
              billing_mode: 'contract',
              filone_conversion_id: 'cc_any',
            }),
          }),
        ],
      }),
    );
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.create',
        args: expect.arrayContaining([
          expect.objectContaining({
            pending_invoice_items_behavior: 'exclude',
            metadata: { filone_conversion_id: 'cc_any', filone_invoice_role: 'first' },
          }),
          { idempotencyKey: 'contract-invoice-cc_any' },
        ]),
      }),
    );
  });

  it('refuses apply when another conversion holds the lease', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({
          pk: `ORG#${ORG}`,
          sk: 'CONTRACT_CONVERSION_LEASE',
          conversionId: 'cc_other',
        }),
      }),
    );
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'conversion_in_progress',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('refuses a retry when the billing row drifts after the manual row', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = env.row();
    stored.subscriptionStatus = SubscriptionStatus.PastDue;
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({ ...stored, pk: `ORG#${ORG}`, sk: 'SUBSCRIPTION' }),
      }),
    );
    env.deps.failAtStep = undefined;
    await expect(applyContractConversion(applyOf(preview, 2), env.deps)).rejects.toMatchObject({
      code: 'preview_drift',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('rechecks the deletion fence before a later write', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'UserInfoTable',
        Item: marshall({ pk: `ORG#${ORG}`, sk: 'PROFILE', deleting: true }),
      }),
    );
    env.deps.failAtStep = undefined;
    await expect(applyContractConversion(applyOf(preview, 2), env.deps)).rejects.toMatchObject({
      code: 'org_deleting',
    });
  });

  it('reads tax from the adopted subscription, not the stored one', async () => {
    const env = world({
      automaticTax: false,
      handBuilt: { automatic_tax: { enabled: true } },
    });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    expect(preview.customerChanges.automaticTax).toStrictEqual({ from: true, to: false });
  });
});

describe('round 2', () => {
  it('leaves the second and third invoices automatic', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const actor = { orgId: ORG, backendConversionId: preview.backendConversionId };
    for (const id of ['in_second', 'in_third']) {
      env.invoices.push({
        ...draftInvoice(id),
        customer: CUSTOMER,
        subscription: 'sub_new',
        auto_advance: true,
        metadata: { filone_conversion_id: 'cc_any', filone_invoice_role: 'later' },
      } as Stripe.Invoice);
      const held = await holdContractInvoice({ ...actor, invoiceId: id }, env.deps);
      expect(held, id).toMatchObject({ ok: true, held: false, invoiceId: id });
    }
    expect(
      env.calls.filter(
        (call) =>
          call.name === 'invoices.update' &&
          (call.args[0] === 'in_second' || call.args[0] === 'in_third'),
      ),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_second')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_third')?.auto_advance).toBe(true);
  });

  it('adds the fee line once when the first item create fails', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failItemOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'hold_first_invoice' });
    expect(env.invoices.find((invoice) => invoice.id === 'in_stub')?.lines?.data).toStrictEqual([]);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true });
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    expect(invoice?.lines?.data).toHaveLength(1);
    expect(invoice?.amount_due).toBe(65806);
    const itemCalls = env.calls.filter((call) => call.name === 'invoiceItems.create');
    expect(itemCalls).toHaveLength(2);
    expect(itemCalls[0]?.args[1]).toStrictEqual({ idempotencyKey: 'contract-invoice-item-cc_any' });
    expect(itemCalls[1]?.args[1]).toStrictEqual({ idempotencyKey: 'contract-invoice-item-cc_any' });
  });

  it('records a declined card as unpaid and a timeout as uncertain', async () => {
    const declined = world();
    const preview = await previewContractConversion(request(), declined.deps);
    await applyContractConversion(applyOf(preview), declined.deps);
    declined.deps.stripe.invoices.pay = async () => {
      throw Object.assign(new Error('declined'), { type: 'card_error', code: 'card_declined' });
    };
    await expect(releaseOf(preview.backendConversionId, declined.deps)).rejects.toMatchObject({
      code: 'invoice_unpaid',
    });
    const unpaid = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      declined.deps,
    );
    expect(unpaid.firstInvoice).toMatchObject({ waitingForRelease: true, paymentStatus: 'unpaid' });
    expect(unpaid.firstInvoice?.releasedAt).toBeUndefined();

    const timedOut = world();
    const second = await previewContractConversion(request(), timedOut.deps);
    await applyContractConversion(applyOf(second), timedOut.deps);
    timedOut.deps.stripe.invoices.pay = async () => {
      throw Object.assign(new Error('timed out'), {
        type: 'StripeConnectionError',
        code: 'timeout',
      });
    };
    await expect(releaseOf(second.backendConversionId, timedOut.deps)).rejects.toMatchObject({
      code: 'invoice_payment_uncertain',
    });
    const uncertain = await statusContractConversion(
      { orgId: ORG, backendConversionId: second.backendConversionId },
      timedOut.deps,
    );
    expect(uncertain.firstInvoice).toMatchObject({
      waitingForRelease: true,
      paymentStatus: 'uncertain',
    });
  });

  it('finishes after a lost manual-row checkpoint', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnStep = 'manual_row';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Manual);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
  });

  it('finishes after a lost contract-row checkpoint', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnStep = 'commit_contract_row';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    expect(env.row()).toMatchObject({
      billingMode: BillingMode.Contract,
      subscriptionId: 'sub_new',
    });
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toHaveLength(1);
  });

  it('accepts the email a failed customer update already wrote', async () => {
    const env = world({ email: 'old@example.com' });
    const preview = await previewContractConversion(
      request({ billingEmail: 'ap@example.com' }),
      env.deps,
    );
    env.failEmailOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'customer_updates' });
    expect(env.customer.email).toBe('ap@example.com');
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true });
  });

  it('keeps a subscription that was created after the anchor passed', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnce = true;
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.now = new Date('2027-01-02T15:00:00.000Z');
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toHaveLength(1);
  });

  it('refuses to close a conversion that is still applying', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const key = marshall({ pk: `ORG#${ORG}`, sk: 'CONTRACT_CONVERSION#cc_any' });
    const got = await env.deps.dynamo.send(
      new GetItemCommand({ TableName: 'BillingTable', Key: key, ConsistentRead: true }),
    );
    const record = unmarshall(got.Item ?? {});
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({ ...record, state: 'applying' }, { removeUndefinedValues: true }),
      }),
    );
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    await expect(
      closeContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'requester-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'not_safe_to_close' });
  });

  it('hands off a failed conversion that has written, and a retry can finish it', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const { handoffContractConversion } = await import('./contract-conversion-apply.ts');
    const handed = await handoffContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId, actor: { id: 'approver-1' } },
      env.deps,
    );
    expect(handed).toMatchObject({
      ok: true,
      action: 'handoff',
      state: 'failed',
      handedOffTo: 'approver-1',
    });
    env.deps.failAtStep = undefined;
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    expect(stored?.lastFailedStep).toBeUndefined();
    expect(stored?.lastErrorCode).toBeUndefined();
    expect(stored?.lastErrorMessage).toBeUndefined();
    expect(stored?.state).toBe('succeeded');
  });

  it('refuses an unmarked manual row with an invoiced no-card subscription before any write', async () => {
    const env = world({
      card: null,
      subscriptionStatus: 'manual',
      collectionMethod: 'send_invoice',
    });
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'old_subscription_invoiced',
      step: 'validate',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'subscriptions.update')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'subscriptions.cancel')).toStrictEqual([]);
    expect(env.row().billingMode).toBeUndefined();
  });

  it('does not let a whole-record save wipe the saved card', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const loaded = await store.get(ORG, preview.backendConversionId);
    if (!loaded) throw new Error('missing conversion');
    delete loaded.cardPaymentMethodId;
    await store.save(loaded);
    const again = await store.get(ORG, preview.backendConversionId);
    expect(again?.cardPaymentMethodId).toBe('pm_saved');
  });

  it('keeps a saved card when the preview is refreshed', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const refreshed = await previewContractConversion(request(), env.deps);
    expect(refreshed.backendConversionId).toBe(preview.backendConversionId);
    expect(refreshed.cardReady).toBe(true);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    expect(stored?.cardPaymentMethodId).toBe('pm_saved');
  });

  it('records the requester, approver, attempt, and outcome on the audit', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const intent = await env.deps.dynamo.send(
      new GetItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: 'CONTRACT_AUDIT#cc_any#intent#1#approved#intent-1-approved',
        }),
      }),
    );
    expect(unmarshall(intent.Item ?? {})).toMatchObject({
      requesterId: 'requester-1',
      approverId: 'approver-1',
      attempt: 1,
      outcome: 'approved',
    });
    const applyAudit = await env.deps.dynamo.send(
      new GetItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: 'CONTRACT_AUDIT#cc_any#apply#1#succeeded#apply-1-succeeded',
        }),
      }),
    );
    expect(unmarshall(applyAudit.Item ?? {})).toMatchObject({
      requesterId: 'requester-1',
      approverId: 'approver-1',
      attempt: 1,
      outcome: 'succeeded',
    });
  });
});

describe('round 3', () => {
  it('applies, closes, and hands off without updating key attributes', async () => {
    const applied = world();
    const preview = await previewContractConversion(request(), applied.deps);
    expect(await applyContractConversion(applyOf(preview), applied.deps)).toMatchObject({
      ok: true,
    });

    const closed = world();
    const closePreview = await previewContractConversion(request(), closed.deps);
    closed.deps.failAtStep = 'validate';
    await applyContractConversion(applyOf(closePreview), closed.deps);
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    expect(
      await closeContractConversion(
        {
          orgId: ORG,
          backendConversionId: closePreview.backendConversionId,
          actor: { id: 'requester-1' },
        },
        closed.deps,
      ),
    ).toMatchObject({ ok: true, state: 'closed' });

    const handed = world();
    const handoffPreview = await previewContractConversion(request(), handed.deps);
    handed.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(handoffPreview), handed.deps);
    const { handoffContractConversion } = await import('./contract-conversion-apply.ts');
    expect(
      await handoffContractConversion(
        {
          orgId: ORG,
          backendConversionId: handoffPreview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        handed.deps,
      ),
    ).toMatchObject({ ok: true, action: 'handoff' });

    await expect(
      applied.deps.dynamo.send(
        new UpdateItemCommand({
          TableName: 'BillingTable',
          Key: marshall({
            pk: `ORG#${ORG}`,
            sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
          }),
          UpdateExpression: 'SET pk = :pk',
          ExpressionAttributeValues: marshall({ ':pk': 'ORG#other' }),
        }),
      ),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('holds one unmarked adopted draft and refuses a draft whose lines differ', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_adopted'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      auto_advance: true,
      metadata: {},
    } as Stripe.Invoice);
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_adopted' } });
    const draft = env.invoices.find((invoice) => invoice.id === 'in_adopted');
    expect(draft?.auto_advance).toBe(false);
    expect(draft?.metadata).toMatchObject({
      filone_conversion_id: 'cc_any',
      filone_invoice_role: 'first',
    });
    expect(draft?.lines?.data).toHaveLength(1);
    env.invoices.push({
      ...draftInvoice('in_paid_later'),
      status: 'paid',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
    } as Stripe.Invoice);
    const later = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_paid_later' },
      env.deps,
    );
    expect(later).toMatchObject({ ok: true, held: false });

    const mismatched = world({ handBuilt: {} });
    mismatched.invoices.push({
      ...draftInvoice('in_bad'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      amount_due: 1,
      lines: { data: [{ description: 'wrong', amount: 1 }], has_more: false },
    } as unknown as Stripe.Invoice);
    const badPreview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      mismatched.deps,
    );
    const failed = await applyContractConversion(applyOf(badPreview), mismatched.deps);
    expect(failed).toMatchObject({ ok: true, firstInvoice: { id: 'in_bad' } });
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const storedMismatch = await conversionStore(
      mismatched.deps.dynamo,
      mismatched.deps.billingTableName,
    ).get(ORG, badPreview.backendConversionId);
    expect(storedMismatch?.invoiceMismatch).toMatchObject({
      review: 'pending',
      invoiceId: 'in_bad',
      amountCents: '1',
    });
    const rejected = await releaseFirstInvoice(
      await reviewedRelease(mismatched, badPreview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_bad',
        reviewedAmountCents: '1',
      }),
      mismatched.deps,
    );
    expect(rejected).toMatchObject({ ok: true, action: 'reject', invoiceId: 'in_bad' });
    expect(mismatched.invoices.find((invoice) => invoice.id === 'in_bad')?.auto_advance).toBe(
      false,
    );

    const ambiguous = world({ handBuilt: {} });
    for (const id of ['in_one', 'in_two']) {
      ambiguous.invoices.push({
        ...draftInvoice(id),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
      } as Stripe.Invoice);
    }
    const ambiguousPreview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      ambiguous.deps,
    );
    expect(await applyContractConversion(applyOf(ambiguousPreview), ambiguous.deps)).toMatchObject({
      ok: false,
      code: 'adopted_invoice_ambiguous',
      step: 'commit_contract_row',
    });
    expect(ambiguous.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
    for (const id of ['in_one', 'in_two']) {
      const invoice = ambiguous.invoices.find((item) => item.id === id);
      expect(invoice?.metadata?.filone_invoice_role).toBeUndefined();
    }
  });

  it('keeps a release claim exclusive and does not replay a declined pay', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const locked = await store.get(ORG, preview.backendConversionId);
    if (!locked) throw new Error('missing conversion');
    locked.releasingBy = 'approver-1';
    locked.releasingUntil = new Date(NOW.getTime() + 60_000).toISOString();
    await store.save(locked);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);

    const declined = world();
    const declinedPreview = await previewContractConversion(request(), declined.deps);
    await applyContractConversion(applyOf(declinedPreview), declined.deps);
    let pays = 0;
    declined.deps.stripe.invoices.pay = async (id, params, options) => {
      declined.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      pays += 1;
      if (pays === 1) throw Object.assign(new Error('declined'), { code: 'card_declined' });
      return stampPaid(declined, id, params?.payment_method);
    };
    await expect(
      releaseOf(declinedPreview.backendConversionId, declined.deps),
    ).rejects.toMatchObject({
      code: 'invoice_unpaid',
    });
    declined.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    await releaseOf(declinedPreview.backendConversionId, declined.deps);
    const keys = declined.calls
      .filter((call) => call.name === 'invoices.pay')
      .map((call) => (call.args[2] as { idempotencyKey?: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('reuses the pay operation after a timeout and checks the live collection method', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    let pays = 0;
    env.deps.stripe.invoices.pay = async (id, params, options) => {
      env.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      pays += 1;
      if (pays === 1) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return stampPaid(env, id, params?.payment_method);
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_payment_uncertain',
    });
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    await releaseOf(preview.backendConversionId, env.deps);
    const keys = env.calls
      .filter((call) => call.name === 'invoices.pay')
      .map((call) => (call.args[2] as { idempotencyKey?: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);

    const mismatched = world();
    const mismatchedPreview = await previewContractConversion(request(), mismatched.deps);
    await applyContractConversion(applyOf(mismatchedPreview), mismatched.deps);
    const live = mismatched.subscription('sub_new');
    if (live) live.collection_method = 'send_invoice';
    await expect(
      releaseOf(mismatchedPreview.backendConversionId, mismatched.deps),
    ).rejects.toMatchObject({ code: 'release_collection_mismatch' });
  });

  it('refuses to cancel when send_invoice was not set by this conversion', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    const original = env.deps.stripe.subscriptions.create.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.create = async (params, options) => {
      const created = await original(params, options);
      const old = env.subscription(OLD);
      if (old) old.collection_method = 'send_invoice';
      return created;
    };
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({
      ok: false,
      code: 'old_subscription_invoiced',
      step: 'close_out_old',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.cancel')).toStrictEqual([]);
  });

  it('does not treat a stop marker as approved when it differs from cancel_at', async () => {
    const env = world();
    const old = env.subscription(OLD);
    if (old) {
      old.metadata = { billing_mode: 'contract', filone_approved_stop: '999' };
      old.cancel_at = 123;
    }
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'contract_subscription_protected',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('does not mark a read-only failure as written and persists drift as failed', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failGenericAtStep = 'validate';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({
      ok: false,
      code: 'outcome_uncertain',
      step: 'validate',
      anythingWritten: false,
      safeToClose: true,
    });
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status).toMatchObject({
      state: 'failed',
      anythingWritten: false,
      outcomeUncertain: false,
    });

    const drifted = world();
    const driftedPreview = await previewContractConversion(request(), drifted.deps);
    let loads = 0;
    const retrieve = drifted.deps.stripe.customers.retrieve.bind(drifted.deps.stripe.customers);
    drifted.deps.stripe.customers.retrieve = async (id) => {
      loads += 1;
      const customer = await retrieve(id);
      if (loads > 2) return { ...customer, email: 'drift@example.com' } as Stripe.Customer;
      return customer;
    };
    const drift = await applyContractConversion(applyOf(driftedPreview), drifted.deps);
    expect(drift).toMatchObject({ ok: false, code: 'preview_drift', step: 'lease' });
    const driftStatus = await statusContractConversion(
      { orgId: ORG, backendConversionId: driftedPreview.backendConversionId },
      drifted.deps,
    );
    expect(driftStatus.state).toBe('failed');
  });

  it('lets an approver abandon a failed conversion and start another preview', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    expect(resolved).toMatchObject({ ok: true, state: 'abandoned' });
    env.deps.newId = () => 'cc_next';
    const next = await previewContractConversion(request(), env.deps);
    expect(next.backendConversionId).toBe('cc_next');
    const { handoffContractConversion } = await import('./contract-conversion-apply.ts');
    await expect(
      handoffContractConversion(
        { orgId: ORG, backendConversionId: next.backendConversionId, actor: { id: 'approver-1' } },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'handoff_not_failed' });
  });

  it('keeps a card saved during apply when the record version moves', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.conflictOnce = true;
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    expect(stored?.cardPaymentMethodId).toBe('pm_during_apply');
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[1]).toStrictEqual({ idempotencyKey: 'contract-subscription-cc_any' });
  });

  it('does not dead-letter a hold for a converted subscription while apply is off', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.applyEnabled = false;
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_later' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, invoiceId: 'in_later' });
    const previewOnly = world({ applyEnabled: false });
    const stored = await previewContractConversion(request(), previewOnly.deps);
    await expect(
      holdContractInvoice(
        { orgId: ORG, backendConversionId: stored.backendConversionId, invoiceId: 'in_later' },
        previewOnly.deps,
      ),
    ).rejects.toMatchObject({ code: 'apply_disabled' });
  });

  it('refuses adopt when tax, status, or the stop instant moved after approval', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const live = env.subscription('sub_handbuilt');
    if (live) live.automatic_tax = { ...live.automatic_tax, enabled: true };
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'adopt_shape_mismatch', step: 'adopt_verify' });
    expect(env.row().billingMode).toBeUndefined();
  });
});

describe('round 4', () => {
  it('adopts a mid-month overage contract with the full allowance', async () => {
    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
    });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: {
          ...request().terms,
          overageEnabled: true,
          stripeSubscriptionId: 'sub_handbuilt',
        },
      }),
      env.deps,
    );
    expect(preview).toMatchObject({
      mode: 'adopt',
      stubFeeCents: '65806',
      stubIncludedTb: '10',
    });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_handbuilt' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
  });

  it('reuses a live-mode price the conversion key can see', async () => {
    const env = world();
    env.priceList.push(
      {
        id: 'price_fee_live',
        active: true,
        livemode: true,
        lookup_key: 'filone_contract_fee_usd_month_120000',
        currency: 'usd',
        unit_amount: 120000,
        recurring: { interval: 'month', usage_type: 'licensed' },
      },
      {
        id: 'price_overage_live',
        active: true,
        livemode: true,
        lookup_key: 'filone_contract_overage_usd_mtr_any_0_10',
        currency: 'usd',
        unit_amount: 0,
        recurring: { interval: 'month', usage_type: 'metered', meter: METER },
      },
    );
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'subscriptions.create',
        args: [
          expect.objectContaining({
            items: [{ price: 'price_fee_live' }, { price: 'price_overage_live' }],
          }),
          { idempotencyKey: 'contract-subscription-cc_any' },
        ],
      }),
    );
  });

  it('leaves the contract subscription unpinned and sets the customer default after close-out', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).not.toHaveProperty('default_payment_method');
    const cancelAt = env.calls.findIndex((call) => call.name === 'subscriptions.cancel');
    const defaultAt = env.calls.findIndex(
      (call) =>
        call.name === 'customers.update' &&
        JSON.stringify(call.args[1]).includes('default_payment_method'),
    );
    expect(cancelAt).toBeGreaterThan(-1);
    expect(defaultAt).toBeGreaterThan(cancelAt);
    expect(env.customer.invoice_settings.default_payment_method).toBe('pm_any');
  });

  it('holds a Stripe cycle invoice on an adopted subscription and keeps a mismatch held', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push(cycleInvoice('in_cycle', 'Contract fee'));
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_cycle', amountCents: '65806' },
    });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle')?.auto_advance).toBe(false);
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle')?.metadata).toMatchObject({
      filone_invoice_role: 'first',
    });

    const created = world({ handBuilt: {} });
    const createdPreview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      created.deps,
    );
    const stubbed = await applyContractConversion(applyOf(createdPreview), created.deps);
    expect(stubbed).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub' } });
    created.invoices.push(cycleInvoice('in_later', 'Contract fee'));
    const later = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: createdPreview.backendConversionId,
        invoiceId: 'in_later',
      },
      created.deps,
    );
    expect(later).toMatchObject({ ok: true, held: false });
    expect(created.invoices.find((invoice) => invoice.id === 'in_later')?.auto_advance).toBe(true);
    expect(later).not.toHaveProperty('alert');

    const mismatched = world({ handBuilt: {} });
    const badPreview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      mismatched.deps,
    );
    await applyContractConversion(applyOf(badPreview), mismatched.deps);
    const stub = mismatched.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ description: '1 × Fil One', amount: 1, price: { id: 'price_base' } }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    const alerted = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: badPreview.backendConversionId,
        invoiceId: 'in_stub',
      },
      mismatched.deps,
    );
    expect(alerted).toMatchObject({ ok: true, held: true, alert: 'amount' });
    const shown = await statusContractConversion(
      { orgId: ORG, backendConversionId: badPreview.backendConversionId },
      mismatched.deps,
    );
    expect(shown.invoiceMismatch).toMatchObject({
      invoiceId: 'in_stub',
      amountCents: '1',
      approvedAmountCents: '65806',
      currency: 'usd',
      reason: 'amount',
      review: 'pending',
    });
    await expect(releaseOf(badPreview.backendConversionId, mismatched.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
  });

  it('does not hold an abandoned conversion', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    env.deps.failAtStep = 'adopt_verify';
    await applyContractConversion(applyOf(preview), env.deps);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    env.invoices.push(cycleInvoice('in_after', 'later'));
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_after' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_after'),
    ).toStrictEqual([]);
  });

  it('fails an expired apply claim before resolve and reports the residual row', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const open = await store.get(ORG, preview.backendConversionId);
    if (!open) throw new Error('missing conversion');
    open.state = 'applying';
    open.attempt = 1;
    open.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    await store.save(open);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'supersede',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    expect(resolved).toMatchObject({
      ok: true,
      state: 'superseded',
      residual: { blocksNewCreate: false, billingMode: null },
    });
    expect(resolved.residual.note).toContain('new preview');
    const again = await store.get(ORG, preview.backendConversionId);
    expect(again?.state).toBe('superseded');
    const repeated = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'supersede',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    expect(repeated).toMatchObject({ ok: true, state: 'superseded', attempt: again?.attempt });
    await expect(
      resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'abandon',
          liveSubscriptionId: null,
          liveBillingMode: null,
          liveStatus: null,
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'resolve_not_failed' });
  });

  it('does not keep a saved card when the preview material changes', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const changed = await previewContractConversion(
      request({ terms: { ...request().terms, amountCents: '100000' } }),
      env.deps,
    );
    expect(changed.cardReady).toBe(false);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    expect(stored?.cardPaymentMethodId).toBeUndefined();
  });

  it('retries an expired apply claim instead of leaving it applying', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const open = await store.get(ORG, preview.backendConversionId);
    if (!open) throw new Error('missing conversion');
    open.state = 'applying';
    open.attempt = 1;
    open.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    await store.save(open);
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: true, stripeSubscriptionId: 'sub_new' });
  });

  it('compares the live subscription and reports a row that still points at the old one', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'verify_new_subscription';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'verify_new_subscription' });
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: 'sub_new',
        liveBillingMode: (env.row().billingMode as string | undefined) ?? null,
        liveStatus: 'active',
      },
      env.deps,
    );
    expect(resolved).toMatchObject({
      ok: true,
      state: 'abandoned',
      stripeSubscriptionId: 'sub_new',
      residual: {
        rowMatchesLiveSubscription: false,
        subscriptionId: OLD,
        blocksNewCreate: true,
      },
    });
    expect(resolved.residual.note).toContain('unmarked_manual_row');
    expect(resolved.residual.note).toContain('Clear the manual mark');
    expect(resolved.residual.note).toContain('billing row still points');
    const audits = ddb
      .commandCalls(TransactWriteItemsCommand)
      .flatMap((call) => call.args[0].input.TransactItems ?? [])
      .map((item) => item.Put?.Item?.sk?.S)
      .filter((sk) => sk?.includes('#resolve#'));
    expect(audits).toHaveLength(1);

    const wrong = world();
    const wrongPreview = await previewContractConversion(request(), wrong.deps);
    wrong.deps.failAtStep = 'verify_new_subscription';
    await applyContractConversion(applyOf(wrongPreview), wrong.deps);
    await expect(
      resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: wrongPreview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'abandon',
          liveSubscriptionId: 'sub_other',
          liveBillingMode: (wrong.row().billingMode as string | undefined) ?? null,
          liveStatus: 'active',
        },
        wrong.deps,
      ),
    ).rejects.toMatchObject({ code: 'live_state_mismatch' });
  });

  it('keeps a claimed invoice when a later save loses a version race', async () => {
    const env = world();
    env.conflictOnInvoice = true;
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.firstInvoice?.id).toBe('in_other');
    expect(stored.invoiceHeld).toBe(true);
  });

  it('refuses a paid invoice whose card or customer is not the approved one', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    if (!invoice) throw new Error('missing invoice');
    invoice.status = 'paid';
    invoice.amount_remaining = 0;
    invoice.default_payment_method = null;
    invoice.payments = {
      data: [
        {
          id: 'py_other',
          status: 'paid',
          amount_paid: 65806,
          payment: {
            payment_intent: {
              status: 'succeeded',
              amount_received: 65806,
              payment_method: 'pm_other',
            },
          },
        },
      ],
      has_more: false,
    } as Stripe.Invoice['payments'];
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_method_mismatch',
    });

    const missingCustomer = world();
    const missingPreview = await previewContractConversion(request(), missingCustomer.deps);
    await applyContractConversion(applyOf(missingPreview), missingCustomer.deps);
    const bare = missingCustomer.invoices.find((item) => item.id === 'in_stub');
    if (!bare) throw new Error('missing invoice');
    (bare as { customer?: string | null }).customer = null;
    await expect(
      releaseOf(missingPreview.backendConversionId, missingCustomer.deps),
    ).rejects.toMatchObject({ code: 'wrong_customer' });

    const otherSubscription = world();
    const otherPreview = await previewContractConversion(request(), otherSubscription.deps);
    await applyContractConversion(applyOf(otherPreview), otherSubscription.deps);
    const moved = otherSubscription.invoices.find((item) => item.id === 'in_stub');
    if (!moved) throw new Error('missing invoice');
    (moved as { subscription?: string }).subscription = 'sub_other';
    await expect(
      releaseOf(otherPreview.backendConversionId, otherSubscription.deps),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
  });

  it('records a second handoff as its own audit', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const { handoffContractConversion } = await import('./contract-conversion-apply.ts');
    const input = {
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      actor: { id: 'approver-1' },
    };
    await handoffContractConversion(input, env.deps);
    await handoffContractConversion(input, env.deps);
    const handoffs = ddb
      .commandCalls(PutItemCommand)
      .map((call) => call.args[0].input.Item?.sk?.S)
      .filter((sk) => sk?.startsWith('CONTRACT_AUDIT#cc_any#handoff#'));
    expect(handoffs).toHaveLength(2);
    expect(new Set(handoffs).size).toBe(2);
  });

  it('does not repair a terminal write when the lease belongs to another conversion', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'validate';
    await applyContractConversion(applyOf(preview), env.deps);
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: 'BillingTable',
        Key: marshall({ pk: `ORG#${ORG}`, sk: 'CONTRACT_CONVERSION_LEASE' }),
        UpdateExpression: 'SET conversionId = :id',
        ExpressionAttributeValues: marshall({ ':id': 'cc_other' }),
      }),
    );
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const failed = await store.get(ORG, preview.backendConversionId);
    if (!failed) throw new Error('missing conversion');
    const { finishStoredTerminal } = await import('./contract-conversion-record-terminal.ts');
    const repaired = await finishStoredTerminal(env.deps.dynamo, env.deps.billingTableName, {
      orgId: ORG,
      conversionId: preview.backendConversionId,
      version: failed.version,
      from: 'failed',
      state: 'abandoned',
      actorId: 'approver-1',
      at: NOW.toISOString(),
      requireNothingWritten: true,
    });
    expect(repaired).toBe(false);
    const after = await store.get(ORG, preview.backendConversionId);
    expect(after?.state).toBe('failed');
    expect(Object.hasOwn(after ?? {}, 'resolvedBy')).toBe(false);
  });

  it('rejects key attributes in REMOVE and in a transaction update', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const key = marshall({
      pk: `ORG#${ORG}`,
      sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
    });
    await expect(
      env.deps.dynamo.send(
        new UpdateItemCommand({
          TableName: 'BillingTable',
          Key: key,
          UpdateExpression: 'REMOVE pk',
        }),
      ),
    ).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(
      env.deps.dynamo.send(
        new UpdateItemCommand({
          TableName: 'BillingTable',
          Key: key,
          UpdateExpression: 'REMOVE #alias',
          ExpressionAttributeNames: { '#alias': 'sk' },
        }),
      ),
    ).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(
      env.deps.dynamo.send(
        new TransactWriteItemsCommand({
          TransactItems: [
            {
              Update: {
                TableName: 'BillingTable',
                Key: key,
                UpdateExpression: 'SET #k = :k, #version = :next',
                ConditionExpression: '#version = :seen',
                ExpressionAttributeNames: { '#k': 'pk', '#version': 'version' },
                ExpressionAttributeValues: marshall({ ':k': 'x', ':seen': 1, ':next': 2 }),
              },
            },
            {
              Update: {
                TableName: 'BillingTable',
                Key: marshall({ pk: `ORG#${ORG}`, sk: 'CONTRACT_CONVERSION_LEASE' }),
                UpdateExpression: 'SET conversionId = :none',
                ConditionExpression: 'conversionId = :id',
                ExpressionAttributeValues: marshall({ ':id': 'cc_any', ':none': '' }),
              },
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });
});

describe('round 5', () => {
  function adoptRequest(overrides: Record<string, unknown> = {}) {
    return request({
      mode: 'adopt',
      terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      ...overrides,
    });
  }

  it('accepts only usd and a positive whole number of gigabytes', async () => {
    const env = world();
    await expect(
      previewContractConversion(
        request({ terms: { ...request().terms, currency: 'eur' } }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invalid_input', message: 'currency must be usd.' });
    await expect(
      previewContractConversion(request({ capTb: '0' }), env.deps),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'capTb must be a positive whole number of gigabytes.',
    });
    await expect(
      previewContractConversion(request({ capTb: '0.0001' }), env.deps),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      previewContractConversion(request({ capTb: '10.0000001' }), env.deps),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'capTb must be a positive whole number of gigabytes.',
    });
    const oneGb = await previewContractConversion(request({ capTb: '0.001' }), env.deps);
    expect(oneGb.ok).toBe(true);
    const half = await previewContractConversion(request({ capTb: '10.5' }), env.deps);
    expect(half.ok).toBe(true);
  });

  it('refuses proration none for a mid-month overage adoption unless it is the comp case', async () => {
    const refused = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
    });
    await expect(
      previewContractConversion(
        adoptRequest({
          terms: {
            ...request().terms,
            stripeSubscriptionId: 'sub_handbuilt',
            proration: 'none',
            overageEnabled: true,
          },
        }),
        refused.deps,
      ),
    ).rejects.toMatchObject({ code: 'proration_none_unsupported' });

    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    const preview = await previewContractConversion(
      adoptRequest({
        firstPeriod: 'comp',
        signingDate: '2026-12-15',
        terms: {
          ...request().terms,
          contractStartDate: '2027-01-01',
          stripeSubscriptionId: 'sub_handbuilt',
          proration: 'none',
          overageEnabled: true,
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    const audits = ddb
      .commandCalls(PutItemCommand)
      .map((call) => call.args[0].input.Item?.sk?.S)
      .filter((sk) => sk?.includes('approved_comp'));
    expect(audits.length).toBeGreaterThan(0);
  });

  it('refuses a subscription that pins a payment method, including on the commit retry', async () => {
    await expect(
      previewContractConversion(
        adoptRequest(),
        world({ handBuilt: { default_payment_method: 'pm_pinned' } }).deps,
      ),
    ).rejects.toMatchObject({ code: 'adopt_shape_mismatch' });
    await expect(
      previewContractConversion(
        adoptRequest(),
        world({ handBuilt: { default_source: 'card_old' } }).deps,
      ),
    ).rejects.toMatchObject({ code: 'adopt_shape_mismatch' });

    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    env.deps.failAtStep = 'commit_contract_row';
    await applyContractConversion(applyOf(preview), env.deps);
    const pinned = env.subscription('sub_handbuilt');
    if (!pinned) throw new Error('missing subscription');
    (pinned as Stripe.Subscription & { default_source?: string }).default_source = 'card_old';
    env.deps.failAtStep = undefined;
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: false, code: 'adopt_shape_mismatch' });
  });

  it('refuses to close an expired apply that already wrote the manual row', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'tenants_active';
    await applyContractConversion(applyOf(preview), env.deps);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const open = await store.get(ORG, preview.backendConversionId);
    if (!open) throw new Error('missing conversion');
    open.state = 'applying';
    open.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    await store.save(open);
    env.deps.failAtStep = 'tenants_active';
    const applied = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'step_failed', step: 'tenants_active' });
    const stored = await store.get(ORG, preview.backendConversionId);
    expect(stored).toMatchObject({
      outcomeUncertain: true,
      safeToClose: false,
      anythingWritten: true,
    });
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    await expect(
      closeContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'requester-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'not_safe_to_close' });
  });

  it('does not expire a claim before the approver check', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
    const open = await store.get(ORG, preview.backendConversionId);
    if (!open) throw new Error('missing conversion');
    open.state = 'applying';
    open.attempt = 1;
    open.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    await store.save(open);
    await expect(
      applyContractConversion({ ...applyOf(preview, 2), approver: { id: 'stranger' } }, env.deps),
    ).rejects.toMatchObject({ code: 'approver_not_allowed' });
    expect((await store.get(ORG, preview.backendConversionId))?.state).toBe('applying');
  });

  it('resolves a subscription whose live status drifted from the verified target', async () => {
    for (const status of ['past_due', 'canceled'] as const) {
      const env = world();
      const preview = await previewContractConversion(request(), env.deps);
      env.deps.failAtStep = 'commit_contract_row';
      await applyContractConversion(applyOf(preview), env.deps);
      const subscription = env.subscription('sub_new');
      if (!subscription) throw new Error('missing subscription');
      subscription.status = status;
      const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
      const resolved = await resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'abandon',
          liveSubscriptionId: 'sub_new',
          liveBillingMode: (env.row().billingMode as string | undefined) ?? null,
          liveStatus: status,
        },
        env.deps,
      );
      expect(resolved).toMatchObject({ ok: true, state: 'abandoned' });
    }

    const drifted = world();
    const preview = await previewContractConversion(request(), drifted.deps);
    drifted.deps.failAtStep = 'commit_contract_row';
    await applyContractConversion(applyOf(preview), drifted.deps);
    const subscription = drifted.subscription('sub_new');
    if (!subscription) throw new Error('missing subscription');
    subscription.status = 'past_due';
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    await expect(
      resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'abandon',
          liveSubscriptionId: 'sub_new',
          liveBillingMode: (drifted.row().billingMode as string | undefined) ?? null,
          liveStatus: 'active',
        },
        drifted.deps,
      ),
    ).rejects.toMatchObject({ code: 'live_state_mismatch' });
  });

  it('charges usage from the price put on the subscription, below, at, and above the allowance', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, overageEnabled: true } }),
      env.deps,
    );
    expect(preview).toMatchObject({ stubIncludedTb: '10' });
    await applyContractConversion(applyOf(preview), env.deps);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    if (!created) throw new Error('The contract subscription was not created.');
    const items = (created.args[0] as { items: { price: string }[] }).items;
    expect(items[1].price).toBe('price_overage');
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const stored = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
      ORG,
      preview.backendConversionId,
    );
    const key = stored?.material.prices.overageLookupKey;
    if (!key) throw new Error('missing overage price');
    const prices = await env.deps.stripe.prices.list({ lookup_keys: [key], limit: 100 });
    const price = prices.data.find((item) => item.id === items[1]?.price);
    if (!price) throw new Error('missing price');
    const included = price.tiers?.[0]?.up_to;
    expect(included).toBe(includedUnits('10'));
    if (included === undefined || included === null) throw new Error('missing allowance');
    expect(graduatedOverageCents(price, included - 1)).toBe('0');
    expect(graduatedOverageCents(price, included)).toBe('0');
    expect(graduatedOverageCents(price, included + 1)).toBe('12');
    const description = env.calls.find((call) => call.name === 'invoiceItems.create')?.args[0] as {
      description?: string;
    };
    expect(description.description).toBe(
      'Contract fee for the rest of the signing month (17/31 days), includes 10 TB',
    );
  });

  it('reconciles a paid invoice from the payment that paid it when the invoice default is null', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.failFinishReleaseOnce = true;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    expect(invoice?.default_payment_method).toBeNull();
    expect(invoice?.payments?.data?.[0]?.payment?.payment_intent).toBe('pi_in_stub');
    expect(env.paymentIntents.get('pi_in_stub')).toMatchObject({
      status: 'succeeded',
      payment_method: 'pm_any',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toHaveLength(1);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release', invoiceId: 'in_stub' });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toHaveLength(1);

    const atFinalize = world();
    const second = await previewContractConversion(request(), atFinalize.deps);
    await applyContractConversion(applyOf(second), atFinalize.deps);
    atFinalize.deps.stripe.invoices.finalizeInvoice = async (id, params) => {
      atFinalize.calls.push({ name: 'invoices.finalizeInvoice', args: [id, params] });
      const found = atFinalize.invoices.find((item) => item.id === id);
      if (found) {
        found.status = 'paid';
        found.amount_remaining = 0;
        found.default_payment_method = null;
        found.payments = {
          data: [
            {
              id: 'py_final',
              status: 'paid',
              amount_paid: 65806,
              payment: {
                charge: {
                  status: 'succeeded',
                  amount_captured: 65806,
                  payment_method: 'pm_any',
                },
              },
            },
          ],
          has_more: false,
        } as Stripe.Invoice['payments'];
      }
      return { ...(found ?? {}), status: 'paid' } as Stripe.Invoice;
    };
    const paid = await releaseOf(second.backendConversionId, atFinalize.deps);
    expect(paid).toMatchObject({ ok: true, invoiceId: 'in_stub' });
    expect(atFinalize.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    const stored = await storedConversion(atFinalize, second.backendConversionId);
    expect(stored.firstInvoice).toMatchObject({ releasedAmountCents: '65806' });
  });

  it('refuses a paid invoice with no payments, a pending charge, or an underpayment', async () => {
    const absent = world();
    const absentPreview = await previewContractConversion(request(), absent.deps);
    await applyContractConversion(applyOf(absentPreview), absent.deps);
    absent.deps.stripe.invoices.pay = async (id, params, options) => {
      absent.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      const found = absent.invoices.find((invoice) => invoice.id === id);
      if (found) {
        found.status = 'paid';
        delete (found as { payments?: unknown }).payments;
      }
      return { ...(found ?? {}), status: 'paid' } as Stripe.Invoice;
    };
    await expect(releaseOf(absentPreview.backendConversionId, absent.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });

    const pending = world();
    const pendingPreview = await previewContractConversion(request(), pending.deps);
    await applyContractConversion(applyOf(pendingPreview), pending.deps);
    pending.deps.stripe.invoices.pay = async (id, params, options) => {
      pending.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      const found = pending.invoices.find((invoice) => invoice.id === id);
      if (found) {
        found.status = 'paid';
        found.payments = {
          data: [
            {
              payment: {
                charge: {
                  id: 'ch_pending',
                  status: 'pending',
                  amount: 65806,
                  payment_method: 'pm_any',
                },
              },
            },
          ],
          has_more: false,
        } as Stripe.Invoice['payments'];
      }
      return { ...(found ?? {}), status: 'paid' } as Stripe.Invoice;
    };
    await expect(releaseOf(pendingPreview.backendConversionId, pending.deps)).rejects.toMatchObject(
      {
        code: 'invoice_amount_mismatch',
      },
    );

    const short = world();
    const shortPreview = await previewContractConversion(request(), short.deps);
    await applyContractConversion(applyOf(shortPreview), short.deps);
    short.deps.stripe.invoices.pay = async (id, params, options) => {
      short.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      const found = short.invoices.find((invoice) => invoice.id === id);
      short.paymentIntents.set('pi_short', {
        id: 'pi_short',
        status: 'succeeded',
        amount_received: 1,
        payment_method: 'pm_any',
      });
      if (found) {
        found.status = 'paid';
        found.payments = {
          data: [{ status: 'paid', amount_paid: 65806, payment: { payment_intent: 'pi_short' } }],
          has_more: false,
        } as Stripe.Invoice['payments'];
      }
      return { ...(found ?? {}), status: 'paid' } as Stripe.Invoice;
    };
    await expect(releaseOf(shortPreview.backendConversionId, short.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('alerts a losing first-invoice claim and does not tag that invoice', async () => {
    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    const preview = await previewContractConversion(
      adoptRequest({
        firstPeriod: 'comp',
        signingDate: '2026-12-15',
        terms: {
          ...request().terms,
          contractStartDate: '2027-01-01',
          stripeSubscriptionId: 'sub_handbuilt',
          proration: 'none',
          overageEnabled: true,
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.loseInvoiceClaimOnce = true;
    const loser = cycleInvoice('in_loser', 'Contract fee for the month', 120000);
    loser.billing_reason = 'subscription_cycle';
    const period = {
      start: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    };
    const feeLine = loser.lines?.data[0] as Stripe.InvoiceLineItem | undefined;
    if (feeLine) {
      feeLine.period = period;
      feeLine.pricing = {
        price_details: { price: 'price_base' },
      } as Stripe.InvoiceLineItem['pricing'];
      feeLine.parent = {
        subscription_item_details: { subscription_item: 'si_base' },
      } as Stripe.InvoiceLineItem['parent'];
    }
    env.invoices.push(loser);
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_loser' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'invoice_claim_lost' });
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_loser')?.metadata?.filone_invoice_role,
    ).toBeUndefined();
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_loser'),
    ).toStrictEqual([]);
    const shown = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(shown.firstInvoice).toMatchObject({ id: 'in_winner' });
  });

  it('returns the committed actor when a concurrent reject wins', async () => {
    const rejected = await heldMismatch();
    rejected.env.loseRejectOnce = true;
    const outcome = await releaseFirstInvoice(
      await reviewedRelease(rejected.env, rejected.preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      rejected.env.deps,
    );
    expect(outcome).toMatchObject({
      ok: true,
      action: 'reject',
      invoiceId: 'in_stub',
      actorId: 'approver-winner',
      at: NOW.toISOString(),
      operationId: 'reject-in_stub',
    });
  });

  it('lets an approver reject a mismatch or release it after review', async () => {
    const rejected = await heldMismatch();
    const outcome = await releaseFirstInvoice(
      await reviewedRelease(rejected.env, rejected.preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      rejected.env.deps,
    );
    expect(outcome).toMatchObject({ ok: true, action: 'reject', invoiceId: 'in_stub' });
    expect(rejected.env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    const shown = await statusContractConversion(
      { orgId: ORG, backendConversionId: rejected.preview.backendConversionId },
      rejected.env.deps,
    );
    expect(shown.invoiceMismatch).toMatchObject({ review: 'rejected', invoiceId: 'in_stub' });

    const accepted = await heldMismatch();
    const released = await releaseFirstInvoice(
      await reviewedRelease(accepted.env, accepted.preview.backendConversionId, {
        review: 'release',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      accepted.env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', invoiceId: 'in_stub' });
    const after = await statusContractConversion(
      { orgId: ORG, backendConversionId: accepted.preview.backendConversionId },
      accepted.env.deps,
    );
    expect(after.invoiceMismatch).toMatchObject({ review: 'released' });
  });

  it('refuses an unexplained charge, a credit, or the wrong currency on a held invoice', async () => {
    const extra = await adoptedStub();
    extra.stub.lines?.data.push({ description: 'setup', amount: 500 } as Stripe.InvoiceLineItem);
    expect(
      await holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: extra.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        extra.env.deps,
      ),
    ).toMatchObject({ alert: 'unexplained' });

    const credit = await adoptedStub();
    credit.stub.lines?.data.push({ description: 'credit', amount: -100 } as Stripe.InvoiceLineItem);
    expect(
      await holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: credit.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        credit.env.deps,
      ),
    ).toMatchObject({ alert: 'credit' });

    const wrongCurrency = await adoptedStub();
    wrongCurrency.stub.currency = 'eur';
    expect(
      await holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: wrongCurrency.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        wrongCurrency.env.deps,
      ),
    ).toMatchObject({ alert: 'currency' });
  });

  it('refuses a second invoice for a period Stripe already billed', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_already'),
      status: 'paid',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: matchingStubLines(65806),
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'stripe_already_invoiced' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
  });

  it('holds one full-period fee when a monthly contract is created on January 1 before 8 AM Phoenix', async () => {
    const env = world();
    env.deps.now = new Date('2027-01-01T14:00:00.000Z');
    const preview = await previewContractConversion(
      request({ contractStartDate: '2027-01-01' }),
      env.deps,
    );
    expect(preview).toMatchObject({ firstPeriod: 'stub', firstInvoiceKind: 'full_period' });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.invoices).toHaveLength(0);
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toHaveLength(0);
    expect(preview.nextAutomatic).toMatchObject({ at: '2027-02-01T15:00:00.000Z' });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      billing_cycle_anchor: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
    });
    env.deps.now = new Date('2027-01-01T15:00:00.000Z');
    env.invoices.push(
      cycleDraftForCreate(
        Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
        120000,
      ),
    );
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    expect(env.invoices.filter((invoice) => invoice.auto_advance === false)).toHaveLength(1);
    expect(env.invoices[0]?.amount_due).toBe(120000);
  });

  it('holds a $500 cycle that carries a $10 credit and stores a pending review', async () => {
    const held = await holdCreditedCycle(1000, 49000);
    expect(held.result).toMatchObject({
      ok: true,
      held: true,
      invoiceId: 'in_cycle_sub_new',
      alert: 'amount',
    });
    expect(held.invoice.auto_advance).toBe(false);
    const stored = await storedConversion(held.env, held.preview.backendConversionId);
    expect(stored.invoiceHeld).toBe(true);
    expect(stored.invoiceMismatch).toMatchObject({ review: 'pending', reason: 'amount' });
  });

  it('holds a $500 cycle whose credit brings the total to zero and stores a pending review', async () => {
    const held = await holdCreditedCycle(50000, 0);
    expect(held.result).toMatchObject({
      ok: true,
      held: true,
      invoiceId: 'in_cycle_sub_new',
      alert: 'amount',
    });
    expect(held.invoice.auto_advance).toBe(false);
    expect(held.invoice.amount_due).toBe(0);
    const stored = await storedConversion(held.env, held.preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({ review: 'pending' });
  });

  it('treats an open cycle that carries a credit as already finalized', async () => {
    const env = world();
    env.deps.now = new Date('2027-01-01T14:00:00.000Z');
    const preview = await previewContractConversion(fiveHundredRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const cycle = creditedCycle(50000, 0);
    cycle.status = 'open';
    env.invoices.push(cycle);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: false,
      invoiceId: 'in_cycle_sub_new',
      alert: 'invoice_not_draft',
    });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toBeUndefined();
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      true,
    );
  });

  it('holds a draft that gains its cycle fee between the list and the decision read', async () => {
    const env = world();
    env.deps.now = new Date('2027-01-01T14:00:00.000Z');
    const preview = await previewContractConversion(
      request({
        terms: { ...request().terms, contractStartDate: '2027-01-01' },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.now = new Date('2027-01-01T15:00:00.000Z');
    const start = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000));
    let draftLists = 0;
    let decided = false;
    const list = env.deps.stripe.invoices.list.bind(env.deps.stripe.invoices);
    const update = env.deps.stripe.invoices.update.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.update = async (id, params) => {
      if (id === 'in_cycle_sub_new') decided = true;
      return update(id, params);
    };
    env.deps.stripe.invoices.list = async (params) => {
      const draftList = !decided && isDraftQuery(params);
      if (draftList) draftLists += 1;
      const page = await list(params);
      if (!draftList) return page;
      return {
        data: page.data.map((invoice) =>
          invoice.id === 'in_cycle_sub_new'
            ? {
                ...invoice,
                amount_due: 0,
                total: 0,
                lines: {
                  data: [
                    {
                      id: 'il_usage',
                      amount: 0,
                      description: 'Storage usage',
                      period: { start: 1, end: 2 },
                    },
                  ],
                  has_more: false,
                },
              }
            : invoice,
        ),
        has_more: page.has_more,
      };
    };
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    // The decision list, then the two eligibility reads. An earlier exclusion scan would be a fourth.
    expect(draftLists).toBe(3);
  });

  it('holds one full-period fee when an annual contract is created on the 1st before 8 AM Phoenix', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          billingCadence: 'annual',
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.invoices).toHaveLength(0);
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toHaveLength(0);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      billing_cycle_anchor: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      items: [{ price: 'price_fee' }, { price: 'price_overage' }],
    });
    expect(created?.args[0]).not.toHaveProperty('cancel_at');
    const stored = env.subscription('sub_new');
    const meter = stored?.items?.data.find(
      (item) => item.price?.recurring?.usage_type === 'metered',
    );
    expect(meter?.price?.recurring?.interval).toBe('month');
    env.invoices.push(
      cycleDraftForCreate(
        Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
        Math.floor(Date.parse('2027-12-01T15:00:00.000Z') / 1000),
        120000,
      ),
    );
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    expect(env.invoices.filter((invoice) => invoice.auto_advance === false)).toHaveLength(1);
  });

  it('holds one year and stops a non-renewing annual contract at that same anchor', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          billingCadence: 'annual',
          autoRenew: false,
          stopDate: null,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    expect(preview.cancelAt).toBe('2027-12-01T15:00:00.000Z');
    expect(preview.nextAutomatic).toBeNull();
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.invoices).toHaveLength(0);
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toHaveLength(0);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      billing_cycle_anchor: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      cancel_at: Math.floor(Date.parse('2027-12-01T15:00:00.000Z') / 1000),
    });
  });

  it('refuses proration none on adopt unless the comp is approved', async () => {
    await expect(
      previewContractConversion(
        adoptRequest({
          terms: {
            ...request().terms,
            stripeSubscriptionId: 'sub_handbuilt',
            proration: 'none',
            overageEnabled: false,
          },
        }),
        world({ handBuilt: {} }).deps,
      ),
    ).rejects.toMatchObject({ code: 'proration_none_unsupported' });
    await expect(
      previewContractConversion(
        adoptRequest({
          firstPeriod: 'comp',
          terms: {
            ...request().terms,
            contractStartDate: '2026-12-22',
            stripeSubscriptionId: 'sub_handbuilt',
            proration: 'none',
            overageEnabled: true,
          },
        }),
        world({
          handBuilt: { items: { data: [licensed(), overageMetered()] } },
          compAllowlist: ['other-org'],
        }).deps,
      ),
    ).rejects.toMatchObject({ code: 'comp_not_allowed' });
  });

  it('holds a comped cycle invoice and releases the period fee', async () => {
    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    const preview = await previewContractConversion(compRequest(), env.deps);
    expect(preview).toMatchObject({
      firstPeriod: 'comp',
      firstInvoiceKind: 'full_period',
      comped: { from: '2026-12-15', through: '2026-12-31', days: 17 },
    });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: null });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    env.deps.applyEnabled = false;
    const period = {
      start: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push(compCycle('in_cycle', period));
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_cycle' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true });
    expect(held).not.toHaveProperty('alert');
    env.deps.applyEnabled = true;
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, invoiceId: 'in_cycle' });
  });

  it('rechecks the comp allowlist at apply', async () => {
    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const preview = await previewContractConversion(compRequest(), env.deps);
    env.deps.compAllowlist = [];
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'comp_not_allowed',
    });
  });

  it('leaves an empty December draft untouched and holds Lot Radio’s January invoice once', async () => {
    const fee = licensed();
    if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
    const env = world({
      handBuilt: { items: { data: [fee, overageMetered()] } },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const period = {
      start: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push({
      ...draftInvoice('in_dec'),
      amount_due: 0,
      total: 0,
      auto_advance: true,
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      lines: { data: [], has_more: false },
    } as unknown as Stripe.Invoice);
    const january = compCycle('in_jan', period);
    january.amount_due = 50000;
    january.total = 50000;
    january.auto_advance = true;
    const lines = january.lines?.data ?? [];
    if (lines[0]) lines[0].amount = 50000;
    env.invoices.push(january);
    const preview = await previewContractConversion(
      compRequest({
        signingDate: '2026-12-22',
        terms: {
          ...compRequest().terms,
          amountCents: '50000',
          overageCentsPerTbMonth: '12000',
        },
      }),
      env.deps,
    );
    expect(preview).toMatchObject({
      comped: { from: '2026-12-22', through: '2026-12-31', days: 10 },
      firstInvoice: { amountCents: '50000' },
    });
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_jan', amountCents: '50000', waitingForRelease: true },
    });
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toHaveLength(0);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_dec'),
    ).toHaveLength(0);
    expect(env.invoices.find((invoice) => invoice.id === 'in_dec')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_jan')?.auto_advance).toBe(false);
  });

  it('leaves a comped December fee line ending at the anchor untouched and holds January', async () => {
    const fee = licensed();
    if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
    const env = world({
      handBuilt: { items: { data: [fee, overageMetered()] } },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push({
      ...draftInvoice('in_dec'),
      amount_due: 0,
      total: 0,
      auto_advance: true,
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: {
        data: [
          {
            id: 'il_comp',
            amount: 0,
            description: 'Comped month',
            period: {
              start: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
              end: anchor,
            },
            pricing: { price_details: { price: 'price_base' } },
            parent: { subscription_item_details: { subscription_item: 'si_base' } },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const january = compCycle('in_jan', {
      start: anchor,
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    });
    january.amount_due = 50000;
    january.total = 50000;
    const lines = january.lines?.data ?? [];
    if (lines[0]) lines[0].amount = 50000;
    env.invoices.push(january);
    const preview = await previewContractConversion(
      compRequest({
        signingDate: '2026-12-22',
        terms: {
          ...compRequest().terms,
          amountCents: '50000',
          overageCentsPerTbMonth: '12000',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_jan', amountCents: '50000', waitingForRelease: true },
    });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_dec'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_dec')?.auto_advance).toBe(true);
  });

  it('leaves a zero December usage draft untouched and holds January once', async () => {
    const fee = licensed();
    if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
    const env = world({
      handBuilt: { items: { data: [fee, overageMetered()] } },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push({
      ...draftInvoice('in_dec'),
      amount_due: 0,
      total: 0,
      auto_advance: true,
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      lines: {
        data: [
          {
            id: 'il_usage',
            amount: 0,
            description: 'Storage usage',
            period: {
              start: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
              end: anchor,
            },
            pricing: { price_details: { price: 'price_overage' } },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const january = compCycle('in_jan', {
      start: anchor,
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    });
    january.amount_due = 50000;
    january.total = 50000;
    const lines = january.lines?.data ?? [];
    if (lines[0]) lines[0].amount = 50000;
    env.invoices.push(january);
    const preview = await previewContractConversion(
      compRequest({
        signingDate: '2026-12-22',
        terms: {
          ...compRequest().terms,
          amountCents: '50000',
          overageCentsPerTbMonth: '12000',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_jan', amountCents: '50000', waitingForRelease: true },
    });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_dec'),
    ).toHaveLength(0);
    expect(env.invoices.filter((invoice) => invoice.auto_advance === false)).toHaveLength(1);
  });

  it('refuses a reject after a release claim', async () => {
    const reviewed = await heldMismatch();
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    stored.releasingUntil = new Date(NOW.getTime() + 60_000).toISOString();
    stored.releasingBy = 'approver-1';
    await saveConversion(reviewed.env, stored);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
  });

  it('refuses release when the customer default changes after a card was saved', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.customer.invoice_settings = {
      ...env.customer.invoice_settings,
      default_payment_method: 'pm_other',
    };
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'card_changed',
    });
  });

  it('closes a preview while apply is switched off', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.applyEnabled = false;
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    const closed = await closeContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'requester-1' },
      },
      env.deps,
    );
    expect(closed).toStrictEqual({
      ok: true,
      action: 'close',
      state: 'closed',
      disposition: 'nothing_applied',
      attempt: 0,
    });
  });

  it('alerts when a waiting adoption cycle invoice is already finalized', async () => {
    const env = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    const preview = await previewContractConversion(compRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const period = {
      start: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
    };
    const cycle = compCycle('in_final', period);
    cycle.status = 'open';
    env.invoices.push(cycle);
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_final' },
      env.deps,
    );
    expect(held).toMatchObject({ held: false, alert: 'invoice_not_draft' });
  });

  it('refuses an unrelated draft before adding a fee line', async () => {
    const env = world();
    env.invoices.push({
      ...draftInvoice('in_unrelated'),
      customer: CUSTOMER,
      subscription: 'sub_new',
    } as Stripe.Invoice);
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'adopted_invoice_ambiguous' });
  });

  it('releases the claim when a prior decline is followed by a non-payment error', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.pay = async () => {
      throw Object.assign(new Error('declined'), { code: 'card_declined' });
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_unpaid',
    });
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const readInvoice = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    let reads = 0;
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      reads += 1;
      if (reads > 1) throw new Error('stripe down');
      return readInvoice(id, params);
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow('stripe down');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.releasingBy).toBeUndefined();
  });

  it('refuses a reviewed release when the invoice changes, and a pending flag does not authorize one', async () => {
    const reviewed = await heldMismatch();
    let reads = 0;
    const invoices = reviewed.env.deps.stripe.invoices;
    const readInvoice = invoices.retrieve.bind(invoices);
    reviewed.env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await readInvoice(id, params);
      reads += 1;
      if (reads < 3) return invoice;
      return { ...invoice, amount_due: 2, total: 2 };
    };
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'release',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_changed' });
    expect(reviewed.env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);

    const raced = await adoptedStub();
    raced.stub.amount_due = 1;
    raced.stub.total = 1;
    const record = await storedConversion(raced.env, raced.preview.backendConversionId);
    record.invoiceMismatch = {
      invoiceId: 'in_stub',
      amountCents: '1',
      approvedAmountCents: '65806',
      currency: 'usd',
      reason: 'amount',
      review: 'pending',
    };
    await expect(collectInvoiceForRelease(record, raced.env.deps)).rejects.toMatchObject({
      code: 'invoice_mismatch',
    });
    expect(raced.env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('clears a pending mismatch once the live invoice matches', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_bad'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      amount_due: 1,
      total: 1,
      lines: { data: [{ id: 'il_wrong', amount: 1, description: 'wrong' }], has_more: false },
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const stub = env.invoices.find((invoice) => invoice.id === 'in_bad');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 65806;
    stub.total = 65806;
    stub.lines = matchingStubLines(65806);
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, invoiceId: 'in_bad' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toBeUndefined();
  });

  it('pays from a succeeded payment when the invoice lists string ids', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.pay = async (id, params, options) => {
      env.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      const found = env.invoices.find((invoice) => invoice.id === id);
      const amount = found?.amount_due ?? 0;
      env.paymentIntents.set('pi_canceled', {
        id: 'pi_canceled',
        status: 'canceled',
        amount_received: 0,
        payment_method: null,
      });
      env.paymentIntents.set('pi_paid', {
        id: 'pi_paid',
        status: 'succeeded',
        amount_received: amount,
        payment_method: 'pm_any',
      });
      const payments = {
        data: [
          { status: 'canceled', payment: { payment_intent: 'pi_canceled' } },
          { status: 'paid', amount_paid: amount, payment: { payment_intent: 'pi_paid' } },
        ],
        has_more: false,
      };
      if (found) {
        found.status = 'paid';
        found.amount_paid = amount;
        found.amount_remaining = 0;
        found.payments = payments as unknown as Stripe.Invoice['payments'];
      }
      return { ...(found ?? {}), payments, status: 'paid' } as Stripe.Invoice;
    };
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true });
  });

  it('refuses an unidentified fee line and reads a fee line on a later page', async () => {
    const unidentified = await adoptedStub();
    unidentified.stub.lines = {
      data: [{ id: 'il_mystery', amount: 65806, description: 'fee' }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    expect(
      await holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: unidentified.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        unidentified.env.deps,
      ),
    ).toMatchObject({ alert: 'fee' });

    const paged = await adoptedStub();
    const lines = matchingStubLines(65806);
    paged.stub.lines = {
      data: [lines.data[1]],
      has_more: true,
    } as unknown as Stripe.Invoice['lines'];
    paged.env.extraLines.set('in_stub', [lines.data[0]] as Stripe.InvoiceLineItem[]);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: paged.preview.backendConversionId,
        invoiceId: 'in_stub',
      },
      paged.env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, alert: 'changed' });

    const repeated = await adoptedStub();
    repeated.stub.lines = {
      data: [{ id: 'il_loop', amount: 65806 }],
      has_more: true,
    } as unknown as Stripe.Invoice['lines'];
    repeated.env.deps.stripe.invoices.listLineItems = async () => ({
      data: [{ id: 'il_loop', amount: 65806 }] as Stripe.InvoiceLineItem[],
      has_more: true,
    });
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: repeated.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        repeated.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_mismatch' });

    const missingTotal = await adoptedStub();
    delete (missingTotal.stub as { total?: number }).total;
    expect(
      await holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: missingTotal.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        missingTotal.env.deps,
      ),
    ).toMatchObject({ alert: 'total' });
  });

  it('marks a same-attempt reclaim uncertain and clears that after a verified success', async () => {
    const stuck = world();
    const stuckPreview = await previewContractConversion(request(), stuck.deps);
    await applyContractConversion(applyOf(stuckPreview), stuck.deps);
    const expired = await storedConversion(stuck, stuckPreview.backendConversionId);
    const last = expired.completedSteps.at(-1);
    expired.completedSteps = expired.completedSteps.filter((step) => step !== last);
    expired.state = 'applying';
    expired.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    expired.outcomeUncertain = false;
    expired.safeToClose = true;
    await saveConversion(stuck, expired);
    await holdLease(stuck, stuckPreview.backendConversionId);
    stuck.deps.failAtStep = last;
    const failed = await applyContractConversion(applyOf(stuckPreview), stuck.deps);
    expect(failed).toMatchObject({ ok: false });
    const uncertain = await storedConversion(stuck, stuckPreview.backendConversionId);
    expect(uncertain.outcomeUncertain).toBe(true);
    expect(uncertain.safeToClose).toBe(false);

    const resumed = world();
    const resumedPreview = await previewContractConversion(request(), resumed.deps);
    await applyContractConversion(applyOf(resumedPreview), resumed.deps);
    const done = await storedConversion(resumed, resumedPreview.backendConversionId);
    done.state = 'applying';
    done.applyExpiresAt = new Date(NOW.getTime() - 1000).toISOString();
    done.outcomeUncertain = true;
    done.safeToClose = false;
    await saveConversion(resumed, done);
    await holdLease(resumed, resumedPreview.backendConversionId);
    const applied = await applyContractConversion(applyOf(resumedPreview), resumed.deps);
    expect(applied).toMatchObject({ ok: true });
    const cleared = await storedConversion(resumed, resumedPreview.backendConversionId);
    expect(cleared.outcomeUncertain).toBe(false);
  });

  it('keeps the release operation when a declined pay crashes before the claim is cleared', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.failReleaseClearOnce = true;
    env.deps.stripe.invoices.pay = async (id, params, options) => {
      env.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      throw Object.assign(new Error('declined'), { code: 'card_declined' });
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow('clear crashed');
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    env.deps.stripe.invoices.pay = async (id, params, options) => {
      env.calls.push({ name: 'invoices.pay', args: [id, params, options] });
      return stampPaid(env, id, params?.payment_method);
    };
    await releaseOf(preview.backendConversionId, env.deps);
    const keys = env.calls
      .filter((call) => call.name === 'invoices.pay')
      .map((call) => (call.args[2] as { idempotencyKey?: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('alerts a webhook hold that cannot finish after the claim', async () => {
    const ambiguous = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    for (const id of ['in_one', 'in_two']) {
      ambiguous.invoices.push({
        ...draftInvoice(id),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      } as unknown as Stripe.Invoice);
    }
    const preview = await previewContractConversion(compRequest(), ambiguous.deps);
    await applyContractConversion(applyOf(preview), ambiguous.deps);
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_one' },
      ambiguous.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'invoice_empty' });
    expect(
      ambiguous.calls.filter(
        (call) => call.name === 'invoices.update' && call.args[0] === 'in_two',
      ),
    ).toHaveLength(0);

    const empty = world({
      handBuilt: { items: { data: [licensed(), overageMetered()] } },
      compAllowlist: ['any-org'],
    });
    const comp = await previewContractConversion(compRequest(), empty.deps);
    await applyContractConversion(applyOf(comp), empty.deps);
    empty.invoices.push({
      ...draftInvoice('in_empty'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: { data: [], has_more: false },
    } as unknown as Stripe.Invoice);
    const blank = await holdContractInvoice(
      { orgId: ORG, backendConversionId: comp.backendConversionId, invoiceId: 'in_empty' },
      empty.deps,
    );
    expect(blank).toMatchObject({ ok: true, held: false, alert: 'invoice_empty' });

    const applying = world();
    const applyingPreview = await previewContractConversion(request(), applying.deps);
    const applied = await applyContractConversion(applyOf(applyingPreview), applying.deps);
    if (!applied.ok || !applied.firstInvoice) throw new Error('missing held invoice');
    const stored = await storedConversion(applying, applyingPreview.backendConversionId);
    stored.state = 'applying';
    const draft = applying.invoices.find((invoice) => invoice.id === applied.firstInvoice?.id);
    if (!draft) throw new Error('missing draft');
    const originalLines = draft.lines;
    const originalAmount = draft.amount_due;
    draft.lines = { data: [], has_more: false } as unknown as Stripe.Invoice['lines'];
    draft.amount_due = 0;
    await saveConversion(applying, stored);
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: applyingPreview.backendConversionId,
          invoiceId: applied.firstInvoice.id,
        },
        applying.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    const kept = await storedConversion(applying, applyingPreview.backendConversionId);
    expect(kept.changedHoldObservation).toBeUndefined();
    expect(kept.holdSnapshot?.lines.length).toBeGreaterThan(0);

    applying.deps.stripe.invoices.update = async () => {
      throw new Error('stripe hold failed');
    };
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: applyingPreview.backendConversionId,
          invoiceId: applied.firstInvoice.id,
        },
        applying.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    applying.deps.stripe.invoices.update = async (id, params) => {
      const found = applying.invoices.find((invoice) => invoice.id === id);
      if (found && params.auto_advance !== undefined) found.auto_advance = params.auto_advance;
      return (found ?? draftInvoice(id)) as Stripe.Invoice;
    };
    draft.lines = originalLines;
    draft.amount_due = originalAmount;
    const retried = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: applyingPreview.backendConversionId,
        invoiceId: applied.firstInvoice.id,
      },
      applying.deps,
    );
    expect(retried).toMatchObject({ ok: true, held: true, invoiceId: applied.firstInvoice.id });
  });

  it('refuses pause collection and discounts on an adopted subscription', async () => {
    await expect(
      previewContractConversion(
        adoptRequest(),
        world({ handBuilt: { pause_collection: { behavior: 'void' } } }).deps,
      ),
    ).rejects.toMatchObject({
      code: 'adopt_shape_mismatch',
      message: expect.stringContaining('pause_collection'),
    });
    await expect(
      previewContractConversion(
        adoptRequest(),
        world({ handBuilt: { discounts: ['di_any'] } }).deps,
      ),
    ).rejects.toMatchObject({
      code: 'adopt_shape_mismatch',
      message: expect.stringContaining('discounts'),
    });
    const item = licensed();
    await expect(
      previewContractConversion(
        adoptRequest(),
        world({
          handBuilt: {
            items: {
              data: [{ ...item, discounts: ['di_item'] }, overageMetered()],
            },
          },
        }).deps,
      ),
    ).rejects.toMatchObject({
      code: 'adopt_shape_mismatch',
      message: expect.stringContaining('discounts'),
    });
  });

  it('bills a three-year yearly contract one year at a time and ends it at the anchor plus three years', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        termYears: 3,
        terms: {
          ...request().terms,
          billingCadence: 'annual',
          autoRenew: false,
          stopDate: null,
          contractEndDate: '2030-01-01',
        },
      }),
      env.deps,
    );
    expect(preview).toMatchObject({
      termYears: 3,
      termEndAt: '2030-01-01T15:00:00.000Z',
      renewalNoticeAt: '2029-10-03T15:00:00.000Z',
      cancelAt: '2030-01-01T15:00:00.000Z',
      periodFeeCents: '120000',
      termInvoices: [
        { at: '2027-01-01T15:00:00.000Z', amountCents: '120000' },
        { at: '2028-01-01T15:00:00.000Z', amountCents: '120000' },
        { at: '2029-01-01T15:00:00.000Z', amountCents: '120000' },
      ],
    });
    expect(preview.stubFeeCents).not.toBe('360000');
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    expect(env.row()).toMatchObject({
      termEndAt: '2030-01-01T15:00:00.000Z',
      renewalNoticeAt: '2029-10-03T15:00:00.000Z',
      termYears: 3,
      autoRenew: false,
    });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      cancel_at: Math.floor(Date.parse('2030-01-01T15:00:00.000Z') / 1000),
      billing_cycle_anchor: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
    });
    const item = env.calls.find((call) => call.name === 'invoiceItems.create');
    expect(item?.args[0]).toMatchObject({ amount: Number(preview.stubFeeCents) });
    const intent = ddb
      .commandCalls(PutItemCommand)
      .map((call) => unmarshall(call.args[0].input.Item ?? {}))
      .find((stored) => stored.kind === 'intent');
    expect(intent).toMatchObject({
      termYears: 3,
      termEndAt: '2030-01-01T15:00:00.000Z',
    });
    const oneYear = await previewContractConversion(request(), world().deps);
    const shorter = await previewContractConversion(
      request({
        termYears: 2,
        terms: { ...request().terms, contractEndDate: '2029-01-01' },
      }),
      world().deps,
    );
    expect(shorter.backendPreviewHash).not.toBe(oneYear.backendPreviewHash);
    expect(shorter).toMatchObject({
      termYears: 2,
      termEndAt: '2029-01-01T15:00:00.000Z',
      cancelAt: null,
    });
    expect(shorter.termInvoices).toHaveLength(24);
    expect(shorter.termInvoices.every((invoice) => invoice.amountCents === '120000')).toBe(true);
    await expect(
      previewContractConversion(request({ termYears: 0 }), world().deps),
    ).rejects.toMatchObject({ code: 'invalid_input', message: 'termYears must be 1, 2, or 3.' });
    await expect(
      previewContractConversion(request({ termYears: 4 }), world().deps),
    ).rejects.toMatchObject({ code: 'invalid_input', message: 'termYears must be 1, 2, or 3.' });
  });

  it('trims the card secret before deciding the setup link is usable', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.cardSetupBaseUrl = 'https://console.test.invalid';
    env.deps.cardSetupTokenSecret = '  unset  ';
    const hidden = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(hidden.cardSetupUrl).toBeNull();
    env.deps.cardSetupTokenSecret = '  card-secret  ';
    const shown = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(shown.cardSetupUrl).toContain('token=');
    expect(shown).toMatchObject({ firstPeriod: 'stub', firstInvoiceKind: 'stub' });
  });

  it('previews Lot Radio through the dispatcher for a renewing and a non-renewing contract', async () => {
    const fee = licensed();
    if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
    const env = world({
      handBuilt: { items: { data: [fee, overageMetered()] } },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const shared = {
      signingDate: '2026-12-22',
      terms: {
        ...compRequest().terms,
        amountCents: '50000',
        overageCentsPerTbMonth: '12000',
      },
    };
    const renewing = await dispatchContractConversion(
      {
        action: 'preview',
        ...compRequest({ ...shared, terms: { ...shared.terms, autoRenew: true } }),
      },
      env.deps,
    );
    expect(renewing).toMatchObject({
      signingDate: '2026-12-22',
      comped: { from: '2026-12-22', through: '2026-12-31', days: 10 },
      firstInvoice: { amountCents: '50000' },
      cancelAt: null,
    });
    const stoppingFee = licensed();
    if (stoppingFee.price) stoppingFee.price = { ...stoppingFee.price, unit_amount: 50000 };
    const stoppingEnv = world({
      handBuilt: {
        items: { data: [stoppingFee, overageMetered()] },
        cancel_at: Math.floor(Date.parse('2028-01-01T15:00:00.000Z') / 1000),
      },
      compAllowlist: ['any-org:sub_handbuilt'],
    });
    const stopping = await dispatchContractConversion(
      {
        action: 'preview',
        ...compRequest({
          ...shared,
          terms: { ...shared.terms, autoRenew: false, contractEndDate: '2028-01-01' },
        }),
      },
      stoppingEnv.deps,
    );
    expect(stopping).toMatchObject({
      signingDate: '2026-12-22',
      cancelAt: '2028-01-01T15:00:00.000Z',
      firstInvoice: { amountCents: '50000' },
    });
  });

  it('refuses a signing date that is not a calendar day', async () => {
    await expect(
      dispatchContractConversion(
        { action: 'preview', ...compRequest({ signingDate: '2026-12-00' }) },
        world({
          handBuilt: { items: { data: [licensed(), overageMetered()] } },
          compAllowlist: ['any-org'],
        }).deps,
      ),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'signingDate is not a real calendar day.',
    });
  });

  it('refuses an ordinary release after a rejected invoice is corrected', async () => {
    const rejected = await heldMismatch();
    await releaseFirstInvoice(
      await reviewedRelease(rejected.env, rejected.preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      rejected.env.deps,
    );
    const stub = rejected.env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 65806;
    stub.total = 65806;
    stub.lines = matchingStubLines(65806);
    await expect(
      releaseOf(rejected.preview.backendConversionId, rejected.env.deps),
    ).rejects.toMatchObject({ code: 'invoice_rejected' });
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(rejected.env, rejected.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_other',
          reviewedAmountCents: '1',
        }),
        rejected.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_changed' });
  });

  it('holds an unconfirmed invoice again while apply is off', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    if (!applied.ok || !applied.firstInvoice) throw new Error('missing held invoice');
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.invoiceHeld = false;
    if (stored.firstInvoice) stored.firstInvoice.waitingForRelease = false;
    await saveConversion(env, stored);
    const draft = env.invoices.find((invoice) => invoice.id === applied.firstInvoice?.id);
    if (draft) draft.auto_advance = true;
    env.deps.applyEnabled = false;
    env.deps.stripe.invoices.update = async () => {
      throw new Error('stripe hold failed');
    };
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: applied.firstInvoice.id,
        },
        env.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    env.deps.stripe.invoices.update = async (id, params) => {
      const found = env.invoices.find((invoice) => invoice.id === id);
      if (found && params.auto_advance !== undefined) found.auto_advance = params.auto_advance;
      if (found && params.metadata) found.metadata = { ...found.metadata, ...params.metadata };
      return (found ?? draftInvoice(id)) as Stripe.Invoice;
    };
    const retried = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: applied.firstInvoice.id,
      },
      env.deps,
    );
    expect(retried).toMatchObject({ ok: true, held: true, invoiceId: applied.firstInvoice.id });
  });

  it('refuses a paid stub whose overlapping line is on the next page before any write', async () => {
    const env = world({ handBuilt: {} });
    const period = {
      start: Math.floor(Date.parse('2026-12-15T07:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push({
      ...draftInvoice('in_paid'),
      status: 'paid',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: {
        data: [{ id: 'il_other', amount: 1, description: 'other', period: { start: 1, end: 2 } }],
        has_more: true,
      },
    } as unknown as Stripe.Invoice);
    env.extraLines.set('in_paid', [
      { id: 'il_overlap', amount: 65806, description: 'fee', period },
    ] as Stripe.InvoiceLineItem[]);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'stripe_already_invoiced' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
  });

  it('refuses an adopted empty draft before any hold when a paid line overlaps on the next page', async () => {
    const env = world({ handBuilt: {} });
    const period = {
      start: Math.floor(Date.parse('2026-12-15T07:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push(
      {
        ...draftInvoice('in_empty'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        amount_due: 0,
        total: 0,
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_paid'),
        status: 'paid',
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: {
          data: [{ id: 'il_other', amount: 1, description: 'other', period: { start: 1, end: 2 } }],
          has_more: true,
        },
      } as unknown as Stripe.Invoice,
    );
    env.extraLines.set('in_paid', [
      { id: 'il_overlap', amount: 65806, description: 'fee', period },
    ] as Stripe.InvoiceLineItem[]);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'stripe_already_invoiced',
      step: 'commit_contract_row',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_empty')?.metadata?.filone_invoice_role,
    ).toBeUndefined();
  });

  it('refuses a paid payment whose amount_paid is not the approved amount', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    if (!invoice) throw new Error('missing invoice');
    invoice.status = 'paid';
    invoice.amount_remaining = 0;
    invoice.payments = {
      data: [
        {
          id: 'py_short',
          status: 'paid',
          amount_paid: 1,
          payment: {
            payment_intent: {
              status: 'succeeded',
              amount_received: 65806,
              payment_method: 'pm_any',
            },
          },
        },
      ],
      has_more: false,
    } as Stripe.Invoice['payments'];
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('counts only the captured charge amount', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    if (!invoice) throw new Error('missing invoice');
    invoice.status = 'paid';
    invoice.amount_remaining = 0;
    invoice.payments = {
      data: [
        { id: 'py_partial', status: 'paid', amount_paid: 65806, payment: { charge: 'ch_partial' } },
      ],
      has_more: false,
    } as Stripe.Invoice['payments'];
    env.charges.set('ch_partial', {
      id: 'ch_partial',
      status: 'succeeded',
      amount: 65806,
      amount_captured: 100,
      payment_method: 'pm_any',
    });
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('asks for a new approval when a default card appears after a preview with none', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    env.customer.invoice_settings = {
      ...env.customer.invoice_settings,
      default_payment_method: 'pm_later',
    };
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'card_changed',
      message: expect.stringContaining('preview that had none'),
    });
  });

  it('names a nothing-applied disposition when a failed conversion is closed', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'validate';
    await applyContractConversion(applyOf(preview), env.deps);
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    await expect(
      closeContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'intruder' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({
      code: 'requester_not_allowed',
      reasons: [{ code: 'requester_not_allowed' }],
      attempt: 1,
    });
    const closed = await closeContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'requester-1' },
      },
      env.deps,
    );
    expect(closed).toMatchObject({
      disposition: 'nothing_applied',
      attempt: 1,
      state: 'closed',
    });
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status).toMatchObject({ state: 'closed', disposition: 'nothing_applied', attempt: 1 });
  });

  it('freezes the genuine cycle when an overlapping fee is already open', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_open_fee'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 120000,
      total: 120000,
      lines: {
        data: [{ id: 'il_open_fee', amount: 120000, period: { start, end } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: false,
      alert: 'stripe_already_invoiced',
    });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
  });

  it('freezes the cycle and a same-period manual fee draft before refusing', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(
      cycleDraftForCreate(start, end, 120000),
      {
        ...draftInvoice('in_manual'),
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        amount_due: 100,
        total: 100,
        lines: {
          data: [
            {
              id: 'il_manual',
              amount: 100,
              description: 'manual fee',
              period: { start, end },
              pricing: { price_details: { price: 'price_fee' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_plain'),
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        amount_due: 40,
        total: 40,
        lines: {
          data: [{ id: 'il_plain', amount: 40, description: 'usage', period: { start, end } }],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_empty'),
        amount_due: 0,
        total: 0,
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice,
    );
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      env.calls.push({ name: 'invoices.retrieve', args: [id] });
      return retrieve(id, params);
    };
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'invoice_already_exists' });
    for (const id of ['in_cycle_sub_new', 'in_manual']) {
      const invoice = env.invoices.find((item) => item.id === id);
      expect(invoice?.auto_advance, id).toBe(false);
      expect(invoice?.metadata?.filone_invoice_role, id).toBeUndefined();
      const index = env.calls.findIndex(
        (call) =>
          call.name === 'invoices.update' &&
          call.args[0] === id &&
          (call.args[1] as { metadata?: unknown }).metadata === undefined,
      );
      expect(env.calls[index - 1], id).toMatchObject({
        name: 'invoices.retrieve',
        args: [id],
      });
    }
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({ review: 'pending' });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_empty'),
    ).toStrictEqual([]);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_plain'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_empty')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_plain')?.auto_advance).toBe(true);
    const cycleUpdate = env.calls.findIndex(
      (call) =>
        call.name === 'invoices.update' &&
        call.args[0] === 'in_cycle_sub_new' &&
        (call.args[1] as { metadata?: unknown }).metadata === undefined,
    );
    const manualUpdate = env.calls.findIndex(
      (call) => call.name === 'invoices.update' && call.args[0] === 'in_manual',
    );
    expect(cycleUpdate).toBeGreaterThan(-1);
    expect(manualUpdate).toBeGreaterThan(cycleUpdate);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
  });

  it('stores the blocked review from the fresh expanded invoice and skips an empty draft', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const record = await storedConversion(env, preview.backendConversionId);
    const subscriptionId = record.stripeSubscriptionId ?? '';
    const period = {
      start: Math.floor(Date.parse(record.material.charges.firstInvoice.periodStart) / 1000),
      end: Math.floor(Date.parse(record.material.charges.firstInvoice.periodEnd) / 1000),
    };
    const claimed = {
      ...draftInvoice('in_claimed'),
      customer: CUSTOMER,
      subscription: subscriptionId,
      parent: { subscription_details: { subscription: subscriptionId } },
      auto_advance: true,
      amount_due: 100,
      total: 100,
      lines: {
        data: [{ id: 'il_claimed', amount: 100, description: 'Stale fee', period }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice;
    env.invoices.push(
      claimed,
      {
        ...draftInvoice('in_manual'),
        customer: CUSTOMER,
        subscription: subscriptionId,
        parent: { subscription_details: { subscription: subscriptionId } },
        auto_advance: true,
        amount_due: 100,
        total: 100,
        lines: {
          data: [
            {
              id: 'il_manual',
              amount: 100,
              description: 'manual fee',
              period,
              pricing: { price_details: { price: 'price_fee' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_empty'),
        customer: CUSTOMER,
        subscription: subscriptionId,
        parent: { subscription_details: { subscription: subscriptionId } },
        auto_advance: true,
        amount_due: 0,
        total: 0,
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice,
    );
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_claimed') return invoice;
      return {
        ...invoice,
        parent: { subscription_details: { subscription: { id: subscriptionId } } },
        subscription: { id: subscriptionId },
        lines: {
          data: [{ id: 'il_claimed', amount: 100, description: 'Refreshed fee', period }],
          has_more: false,
        },
      } as unknown as Stripe.Invoice;
    };
    const update = env.deps.stripe.invoices.update.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.update = async (id, params) => {
      if (id !== 'in_claimed') expect(record.invoiceMismatch?.review).toBe('pending');
      return update(id, params);
    };
    const before = env.calls.length;
    const frozen = await freezeBlockedClaim(
      record,
      claimed,
      new ContractConversionRefused(
        'invoice_already_exists',
        'A manual invoice already covers the approved first period.',
      ),
      env.deps,
    );
    expect(frozen).toBe(true);
    const updates = env.calls
      .slice(before)
      .filter((call) => call.name === 'invoices.update')
      .map((call) => call.args[0]);
    expect(updates).toStrictEqual(['in_claimed', 'in_stub', 'in_manual']);
    expect(updates).not.toContain('in_empty');
    expect(record.invoiceMismatch).toMatchObject({
      review: 'pending',
      lines: [{ description: 'Refreshed fee', amountCents: '100' }],
    });
  });

  it('does not freeze related drafts when the fresh claimed invoice is not eligible', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const record = await storedConversion(env, preview.backendConversionId);
    const subscriptionId = record.stripeSubscriptionId ?? '';
    const claimed = {
      ...draftInvoice('in_claimed'),
      customer: CUSTOMER,
      subscription: subscriptionId,
      parent: { subscription_details: { subscription: subscriptionId } },
      auto_advance: true,
      lines: { data: [{ id: 'il_claimed', amount: 100, description: 'fee' }], has_more: false },
    } as unknown as Stripe.Invoice;
    env.invoices.push(claimed, {
      ...draftInvoice('in_manual'),
      customer: CUSTOMER,
      subscription: subscriptionId,
      parent: { subscription_details: { subscription: subscriptionId } },
      auto_advance: true,
      amount_due: 100,
      total: 100,
      lines: {
        data: [{ id: 'il_manual', amount: 100, description: 'manual fee' }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_claimed') return invoice;
      return { ...invoice, customer: 'cus_other' } as Stripe.Invoice;
    };
    const before = env.calls.length;
    const frozen = await freezeBlockedClaim(
      record,
      claimed,
      new ContractConversionRefused(
        'stripe_already_invoiced',
        'Stripe already invoiced this period.',
      ),
      env.deps,
    );
    expect(frozen).toBe(false);
    expect(env.calls.slice(before).filter((call) => call.name === 'invoices.update')).toStrictEqual(
      [],
    );
    expect(record.invoiceMismatch).toBeUndefined();
    expect(env.invoices.find((invoice) => invoice.id === 'in_manual')?.auto_advance).toBe(true);
  });

  it('freezes a claimed draft when a covering invoice appears on redelivery', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000));
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: env.deps.billingTableName,
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
        }),
        UpdateExpression:
          'SET firstInvoice = :invoice, invoiceHeld = :held, draftInvoiceId = :draft',
        ExpressionAttributeValues: marshall({
          ':invoice': {
            id: 'in_cycle_sub_new',
            amountCents: '120000',
            currency: 'usd',
            dueDate: null,
            lines: [],
            waitingForRelease: false,
          },
          ':held': false,
          ':draft': 'in_cycle_sub_new',
        }),
      }),
    );
    env.invoices.push({
      ...draftInvoice('in_open_cover'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 120000,
      total: 120000,
      lines: {
        data: [{ id: 'il_cover', amount: 120000, period: { start, end } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'stripe_already_invoiced' });
    const cycle = env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new');
    expect(cycle?.auto_advance).toBe(false);
    expect(cycle?.metadata?.filone_invoice_role).toBeUndefined();
    const after = await storedConversion(env, preview.backendConversionId);
    expect(after.invoiceMismatch).toMatchObject({
      review: 'pending',
      reason: 'stripe_already_invoiced',
    });
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
  });

  it('does not treat a zero usage line as prior billing', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_usage'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 0,
      total: 0,
      lines: {
        data: [{ id: 'il_usage', amount: 0, description: 'usage', period: { start, end } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    expect(held.alert).not.toBe('stripe_already_invoiced');
  });

  it('holds the unique cycle when the event is for a different invoice', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_event'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 40,
      total: 40,
      billing_reason: 'manual',
      lines: {
        data: [{ id: 'il_event', amount: 40, period: { start: 1, end: 2 } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_event' },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: true,
      invoiceId: 'in_cycle_sub_new',
      eventInvoiceId: 'in_event',
      alert: 'unrelated_draft in_event',
    });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
  });

  it('freezes every unmarked candidate when two cycle drafts overlap', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const second = cycleDraftForCreate(start, end, 120000);
    second.id = 'in_cycle_two';
    env.invoices.push(cycleDraftForCreate(start, end, 120000), second);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'adopted_invoice_ambiguous' });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_two')?.auto_advance).toBe(false);
  });

  it('refuses a same-period manual fee before a customer-visible write', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push({
      ...draftInvoice('in_manual'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      billing_reason: 'manual',
      lines: {
        data: [{ id: 'il_manual', amount: 120000, period: { start, end } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'customers.update')).toStrictEqual([]);
  });

  it('refuses a nonzero open invoice whose lines were not returned', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_blank'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      amount_due: 100,
      total: 100,
      lines: undefined,
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'stripe_already_invoiced' });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
  });

  it('does not call Stripe when the uncertain send was not stored', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.loseUncertainOnce = true;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_send_unreconciled',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.emailSendState).toBe('prepared');
    expect(status.emailSendPreparedAt).toBe(NOW.toISOString());
    expect(status.emailSendUncertainAt).toBeNull();
  });

  it('reconciles an uncertain send as confirmed or back to retry', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async () => {
      throw new Error('stripe unavailable');
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
      'stripe unavailable',
    );
    const invoice = env.invoices.find((item) => item.id === 'in_stub');
    if (!invoice) throw new Error('missing stub');
    expect('sent' in invoice).toBe(false);
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'requester-1' },
          disposition: 'confirmed',
          evidence: 'the invoice page shows sent',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'approver_not_allowed' });
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'confirmed',
          evidence: 'the invoice page shows sent',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    env.sentInvoiceIds.add('in_stub');
    const confirmed = await dispatchContractConversion(
      {
        action: 'reconcile_send',
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'confirmed',
        evidence: 'the invoice page shows sent',
      },
      env.deps,
    );
    expect(confirmed).toMatchObject({
      ok: true,
      action: 'reconcile_send',
      emailSendState: 'confirmed',
    });
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status).toMatchObject({
      emailSendState: 'confirmed',
      emailSendUncertainAt: NOW.toISOString(),
      emailSendConfirmedAt: NOW.toISOString(),
    });
    const audit = await env.deps.dynamo.send(
      new GetItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_AUDIT#cc_any#release#1#send_confirmed#reconcile-cc_any-confirmed-${NOW.toISOString()}`,
        }),
      }),
    );
    expect(unmarshall(audit.Item ?? {})).toMatchObject({
      actorId: 'approver-1',
      evidence: 'the invoice page shows sent',
    });
  });

  it('refuses both reconcile dispositions when send evidence cannot be read', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async () => {
      throw new Error('stripe unavailable');
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
      'stripe unavailable',
    );
    env.eventsUnreadable = true;
    const requestFor = (disposition: 'confirmed' | 'retry') => ({
      action: 'reconcile_send' as const,
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      actor: { id: 'approver-1' },
      disposition,
      evidence: 'the events list failed',
    });
    await expect(
      dispatchContractConversion(requestFor('confirmed'), env.deps),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    await expect(dispatchContractConversion(requestFor('retry'), env.deps)).rejects.toMatchObject({
      code: 'invoice_send_unreconciled',
    });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.emailSendState).toBe('uncertain');
  });

  it('pages invoice.sent events until the sent invoice is found', async () => {
    const { env, preview } = await uncertainSend();
    const created = Math.floor(NOW.getTime() / 1000);
    env.eventPages = [
      {
        data: [
          {
            id: 'evt_other',
            type: 'invoice.sent',
            created,
            data: { object: { id: 'in_other' } },
          },
        ],
        has_more: true,
      },
      {
        data: [
          {
            id: 'evt_stub',
            type: 'invoice.sent',
            created,
            data: { object: { id: 'in_stub' } },
          },
        ],
        has_more: false,
      },
    ];
    const confirmed = await dispatchContractConversion(
      {
        action: 'reconcile_send',
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'confirmed',
        evidence: 'the second page shows sent',
      },
      env.deps,
    );
    expect(confirmed).toMatchObject({ ok: true, emailSendState: 'confirmed' });
    const lists = env.calls.filter((call) => call.name === 'events.list');
    expect(lists[0]?.args[0]).toMatchObject({
      type: 'invoice.sent',
      created: { gte: expect.any(Number) },
    });
    expect(lists[1]?.args[0]).toMatchObject({ starting_after: 'evt_other' });
  });

  it('treats a send older than the event window as unreadable', async () => {
    const { env, preview } = await uncertainSend();
    env.deps.now = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000);
    const before = env.calls.filter((call) => call.name === 'events.list').length;
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'confirmed',
          evidence: 'the send is older than Stripe keeps',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    expect(env.calls.filter((call) => call.name === 'events.list')).toHaveLength(before);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.emailSendState).toBe('uncertain');
  });

  it('treats an invoice.sent event without an invoice id as unreadable', async () => {
    const { env, preview } = await uncertainSend();
    env.eventPages = [
      {
        data: [
          {
            id: 'evt_bad',
            type: 'invoice.sent',
            created: Math.floor(NOW.getTime() / 1000),
            data: {},
          },
        ],
        has_more: false,
      },
    ];
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'retry',
          evidence: 'the event has no invoice',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.emailSendState).toBe('uncertain');
  });

  it('refuses reconcile when apply is switched off', async () => {
    const { env, preview } = await uncertainSend();
    env.deps.applyEnabled = false;
    const before = env.calls.filter((call) => call.name === 'events.list').length;
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'confirmed',
          evidence: 'apply is off',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'apply_disabled' });
    expect(env.calls.filter((call) => call.name === 'events.list')).toHaveLength(before);
  });

  it('refuses a reconcile while a release claim is open', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async () => {
      throw new Error('stripe unavailable');
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
      'stripe unavailable',
    );
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.releasingUntil = new Date(NOW.getTime() + 60_000).toISOString();
    await saveConversion(env, stored);
    await expect(
      dispatchContractConversion(
        {
          action: 'reconcile_send',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'retry',
          evidence: 'a release is still claimed',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    const after = await storedConversion(env, preview.backendConversionId);
    expect(after.emailSendState).toBe('uncertain');
  });

  it('resets an uncertain send that Stripe has not sent', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      throw new Error('stripe unavailable');
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
      'stripe unavailable',
    );
    const earlier = '2026-12-15T17:00:00.000Z';
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: env.deps.billingTableName,
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
        }),
        UpdateExpression: 'SET emailSendPreparedAt = :at',
        ExpressionAttributeValues: marshall({ ':at': earlier }),
      }),
    );
    const reset = await dispatchContractConversion(
      {
        action: 'reconcile_send',
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'retry',
        evidence: 'the invoice page does not show sent',
      },
      env.deps,
    );
    expect(reset).toMatchObject({ ok: true, action: 'reconcile_send', emailSendState: 'prepared' });
    const prepared = await storedConversion(env, preview.backendConversionId);
    expect(prepared.emailSendPreparedAt).toBe(NOW.toISOString());
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ action: 'release' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(2);
  });

  it('stores the stub hold snapshot after the fee line is added', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.holdSnapshot).toMatchObject({
      invoiceId: 'in_stub',
      status: 'draft',
      autoAdvance: false,
    });
  });

  it('records the clock time of the Stripe read on the hold snapshot', async () => {
    const readAt = '2026-12-16T03:04:05.000Z';
    const env = world({ clock: () => new Date(readAt) });
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.holdSnapshot?.readAt).toBe(readAt);
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.holdSnapshot).toMatchObject({ readAt });
  });

  it('finishes an unfrozen claim for the recorded other invoice while apply is off', async () => {
    const { env, preview } = await unfrozenStub();
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: env.deps.billingTableName,
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
        }),
        UpdateExpression: 'SET otherInvoiceId = :other',
        ExpressionAttributeValues: marshall({ ':other': 'in_other' }),
      }),
    );
    env.deps.applyEnabled = false;
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_other',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_stub' });
  });

  it('changes the invoice digest when the id, amount, discount, tax, description, or quantity changes', () => {
    const line = {
      id: 'il_fee',
      amount: 50000,
      description: 'Contract fee',
      quantity: 1,
      period: { start: 1, end: 2 },
      pricing: { price_details: { price: 'price_fee' } },
    } as Stripe.InvoiceLineItem;
    const invoice = {
      id: 'in_digest',
      currency: 'usd',
      due_date: 1,
      amount_due: 50000,
      total: 50000,
      discounts: [],
      total_discount_amounts: [],
      total_taxes: [],
    } as unknown as Stripe.Invoice;
    const digest = invoiceSnapshotDigest(invoice, [line]);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain('\n');
    expect(invoiceSnapshotDigest({ ...invoice, id: 'in_other' }, [line])).not.toBe(digest);
    expect(invoiceSnapshotDigest({ ...invoice, amount_due: 1 }, [line])).not.toBe(digest);
    expect(invoiceSnapshotDigest({ ...invoice, total: 1 }, [line])).not.toBe(digest);
    expect(
      invoiceSnapshotDigest({ ...invoice, discounts: ['di_any'] } as Stripe.Invoice, [line]),
    ).not.toBe(digest);
    expect(
      invoiceSnapshotDigest(
        {
          ...invoice,
          total_taxes: [{ amount: 50, tax_rate_details: { tax_rate: 'txr_any' } }],
        } as unknown as Stripe.Invoice,
        [line],
      ),
    ).not.toBe(digest);
    expect(invoiceSnapshotDigest(invoice, [{ ...line, description: 'Other fee' }])).not.toBe(
      digest,
    );
    expect(invoiceSnapshotDigest(invoice, [{ ...line, quantity: 2 }])).not.toBe(digest);
  });

  it('retries a lost fee-item checkpoint and refuses a different stored item', async () => {
    const env = world();
    env.loseFeeItemOnce = true;
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.feeInvoiceItemId).toBe('ii_in_stub');

    const other = world();
    other.loseFeeItemOnce = true;
    other.loseFeeItemDifferent = true;
    const otherPreview = await previewContractConversion(request(), other.deps);
    const refused = await applyContractConversion(applyOf(otherPreview), other.deps);
    expect(refused).toMatchObject({ ok: false, code: 'invoice_not_held' });
    const kept = await storedConversion(other, otherPreview.backendConversionId);
    expect(kept.feeInvoiceItemId).toBe('ii_other');
  });

  it('keeps a worker claim that lands while a stub fee item is created', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const workerInvoice = {
      id: 'in_worker',
      amountCents: '1',
      currency: 'usd',
      dueDate: null,
      lines: [],
      waitingForRelease: true,
    };
    env.onFeeItem = async () => {
      const { conversionStore } = await import('./contract-conversion-record.ts');
      const store = conversionStore(env.deps.dynamo, env.deps.billingTableName);
      const record = await store.get(ORG, preview.backendConversionId);
      if (!record || record.firstInvoice) return;
      await env.deps.dynamo.send(
        new PutItemCommand({
          TableName: 'BillingTable',
          Item: marshall(
            {
              ...record,
              pk: `ORG#${ORG}`,
              sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
              firstInvoice: workerInvoice,
              invoiceHeld: true,
              holdSnapshot: {
                invoiceId: 'in_worker',
                status: 'draft',
                autoAdvance: false,
                amountCents: '1',
                currency: 'usd',
                dueDate: null,
                snapshotDigest: 'worker',
                lines: [],
              },
              version: record.version + 1,
            },
            { removeUndefinedValues: true },
          ),
        }),
      );
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.firstInvoice?.id).toBe('in_worker');
    expect(stored.holdSnapshot).toMatchObject({ invoiceId: 'in_worker', autoAdvance: false });
  });

  it('does not write when a redelivered claim is already open', async () => {
    const { env, preview, updates } = await unfrozenStub();
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.status = 'open';
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'invoice_not_draft' });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toHaveLength(updates);
  });

  it('does not write when a redelivered claim is marked by another conversion', async () => {
    const { env, preview, updates } = await unfrozenStub();
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.metadata = { ...stub.metadata, filone_conversion_id: 'cc_other' };
    await expect(
      holdContractInvoice(
        { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toHaveLength(updates);
  });

  it('freezes a claimed draft when a covering duplicate appears before the hold finishes', async () => {
    const { env, preview, updates } = await unfrozenStub();
    env.invoices.push({
      ...draftInvoice('in_cover'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 100,
      total: 100,
      lines: { data: [{ id: 'il_cover', amount: 100 }], has_more: false },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'invoice_already_exists' });
    const written = env.calls.filter((call) => call.name === 'invoices.update').slice(updates);
    expect(written.length).toBeGreaterThan(0);
    expect(
      written.every((call) => {
        const params = call.args[1] as { auto_advance?: boolean; metadata?: unknown };
        return params.auto_advance === false && params.metadata === undefined;
      }),
    ).toBe(true);
  });

  it('refuses the subscription create when the anchor passes at the Stripe call', async () => {
    const env = world({
      now: new Date('2026-12-01T14:59:59.999Z'),
      clock: () => new Date('2026-12-01T15:00:00.001Z'),
    });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'anchor_passed',
    });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
    expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Active);
  });

  it('refuses when the handler clock reaches 8 AM after the last lookup', async () => {
    const { readFreshClock } = await import('./contract-conversion-clock.ts');
    const start = new Date('2026-12-01T14:59:59.999Z');
    let instant = start.getTime();
    const RealDate = Date;
    const env = world({ now: start, clock: readFreshClock });
    const retrieve = env.deps.stripe.customers.retrieve.bind(env.deps.stripe.customers);
    env.deps.stripe.customers.retrieve = async (id) => {
      instant = Date.parse('2026-12-01T15:00:00.001Z');
      return retrieve(id);
    };
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const MockDate = function MockDate(this: Date, ...args: unknown[]) {
      if (args.length === 0) return new RealDate(instant);
      return new RealDate(...(args as ConstructorParameters<typeof RealDate>));
    } as unknown as DateConstructor;
    MockDate.now = () => instant;
    MockDate.parse = RealDate.parse;
    MockDate.UTC = RealDate.UTC;
    Object.defineProperty(MockDate, 'prototype', { value: RealDate.prototype });
    const previous = globalThis.Date;
    globalThis.Date = MockDate;
    try {
      await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
        code: 'anchor_passed',
      });
      expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
      expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Active);
    } finally {
      globalThis.Date = previous;
    }
  });

  it('refuses a millisecond after 08:00 through the handler before the row goes manual', async () => {
    const { readFreshClock } = await import('./contract-conversion-clock.ts');
    const start = new Date('2026-12-01T14:59:59.999Z');
    let instant = start.getTime();
    const RealDate = Date;
    const env = world({ now: start, clock: readFreshClock });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const list = env.deps.stripe.subscriptions.list.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.list = async (params) => {
      instant = Date.parse('2026-12-01T15:00:00.001Z');
      return list(params);
    };
    const MockDate = function MockDate(this: Date, ...args: unknown[]) {
      if (args.length === 0) return new RealDate(instant);
      return new RealDate(...(args as ConstructorParameters<typeof RealDate>));
    } as unknown as DateConstructor;
    MockDate.now = () => instant;
    MockDate.parse = RealDate.parse;
    MockDate.UTC = RealDate.UTC;
    Object.defineProperty(MockDate, 'prototype', { value: RealDate.prototype });
    const previous = globalThis.Date;
    globalThis.Date = MockDate;
    try {
      const { handleWith } = await import('../handlers/convert-contract.ts');
      const applied = await handleWith({ action: 'apply', ...applyOf(preview) }, env.deps);
      expect(applied).toMatchObject({ ok: false, code: 'anchor_passed' });
      expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
      expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Active);
    } finally {
      globalThis.Date = previous;
    }
  });

  it('refuses at the manual-row commit when the clock passes after the anchor check', async () => {
    const start = new Date('2026-12-01T14:59:59.999Z');
    const passed = new Date('2026-12-01T15:00:00.001Z');
    let reads = 0;
    const env = world({
      now: start,
      clock: () => {
        reads += 1;
        return reads === 1 ? start : passed;
      },
    });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'anchor_passed' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
    expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Active);
  });

  it('refuses the subscription create when the customer read crosses 08:00', async () => {
    const start = new Date('2026-12-01T14:59:59.999Z');
    let instant = start.getTime();
    let armRetrieve = false;
    const env = world({ now: start, clock: () => new Date(instant) });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const list = env.deps.stripe.subscriptions.list.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.list = async (params) => {
      const page = await list(params);
      if (env.row().subscriptionStatus === SubscriptionStatus.Manual) armRetrieve = true;
      return page;
    };
    const retrieve = env.deps.stripe.customers.retrieve.bind(env.deps.stripe.customers);
    env.deps.stripe.customers.retrieve = async (id: string) => {
      if (armRetrieve) instant = Date.parse('2026-12-01T15:00:00.001Z');
      return retrieve(id);
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'anchor_passed' });
    expect(env.calls.filter((call) => call.name === 'subscriptions.create')).toStrictEqual([]);
    expect(env.row().subscriptionStatus).toBe(SubscriptionStatus.Manual);
  });

  it('leaves a February draft untouched when January is finalized and unclaimed', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const januaryStart = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const februaryStart = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const marchStart = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
    env.invoices.push(
      {
        ...draftInvoice('in_january'),
        status: 'open',
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        billing_reason: 'subscription_cycle',
        amount_due: 120000,
        total: 120000,
        lines: {
          data: [
            {
              id: 'il_january',
              amount: 120000,
              period: { start: januaryStart, end: februaryStart },
              pricing: { price_details: { price: 'price_fee' } },
              parent: { subscription_item_details: { subscription_item: 'si_base' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_february'),
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        billing_reason: 'subscription_cycle',
        auto_advance: true,
        amount_due: 120000,
        total: 120000,
        lines: {
          data: [
            {
              id: 'il_february',
              amount: 120000,
              period: { start: februaryStart, end: marchStart },
              pricing: { price_details: { price: 'price_fee' } },
              parent: { subscription_item_details: { subscription_item: 'si_base' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
    );
    const before = env.calls.filter((call) => call.name === 'invoices.update').length;
    env.loseMismatchOnce = true;
    const held = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_february' },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false, alert: 'stripe_already_invoiced' });
    const february = env.invoices.find((invoice) => invoice.id === 'in_february');
    expect(february?.auto_advance).toBe(true);
    expect(february?.metadata?.filone_invoice_role).toBeUndefined();
    expect(env.calls.filter((call) => call.name === 'invoices.update').length).toBe(before);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      review: 'pending',
      reason: 'stripe_already_invoiced',
    });
  });

  it('refuses two empty adopted stub drafts before commit', async () => {
    const env = world({ handBuilt: {} });
    const empty = (id: string) =>
      ({
        ...draftInvoice(id),
        amount_due: 0,
        total: 0,
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      }) as unknown as Stripe.Invoice;
    env.invoices.push(empty('in_one'), empty('in_two'));
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'adopted_invoice_ambiguous' });
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'customers.update')).toStrictEqual([]);
  });

  it('adopts the empty stub and leaves a zero predecessor with lines untouched', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push(
      {
        ...draftInvoice('in_empty'),
        amount_due: 0,
        total: 0,
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_prev'),
        amount_due: 0,
        total: 0,
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: {
          data: [
            {
              id: 'il_prev',
              amount: 0,
              description: 'Storage usage',
              period: { start: 0, end: 1 },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
    );
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_empty' } });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_prev'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_prev')?.auto_advance).toBe(true);
  });

  it('refuses a stub whose zero fee line ends at the anchor', async () => {
    const env = world({ handBuilt: {} });
    const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(
      {
        ...draftInvoice('in_empty'),
        amount_due: 0,
        total: 0,
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_comp'),
        amount_due: 0,
        total: 0,
        auto_advance: true,
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: {
          data: [
            {
              id: 'il_comp',
              amount: 0,
              description: 'Comped month',
              metadata: { filone_conversion_id: 'cc_any' },
              period: {
                start: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
                end: anchor,
              },
              parent: {
                type: 'invoice_item_details',
                invoice_item_details: { invoice_item: 'ii_comp' },
              },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
    );
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'invoices.update')).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_comp')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_empty')?.auto_advance).toBe(true);
  });

  it('refuses an adopted stub whose fee is hidden by a credit', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_offset'),
      amount_due: 0,
      total: 0,
      auto_advance: true,
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: {
        data: [
          {
            id: 'il_fee',
            amount: 100,
            description: 'fee',
            metadata: { filone_conversion_id: 'cc_any' },
            parent: {
              type: 'invoice_item_details',
              invoice_item_details: { invoice_item: 'ii_fee' },
            },
          },
          { id: 'il_credit', amount: -100, description: 'credit' },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_offset'),
    ).toStrictEqual([]);
  });

  it('refuses to add a fee when the draft already has a fee and an offsetting credit', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    let reads = 0;
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_stub') return invoice;
      reads += 1;
      if (reads < 2) return invoice;
      invoice.amount_due = 0;
      invoice.total = 0;
      invoice.lines = {
        data: [
          { id: 'il_fee', amount: 100, description: 'fee' },
          { id: 'il_credit', amount: -100, description: 'credit' },
        ],
        has_more: false,
      } as unknown as Stripe.Invoice['lines'];
      return invoice;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toStrictEqual([]);
  });

  it('does not treat an unidentified line outside the period as prior billing', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_outside'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 40,
      total: 40,
      lines: {
        data: [{ id: 'il_out', amount: 40, period: { start: 1, end: 2 } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
    expect(held.alert).not.toBe('stripe_already_invoiced');
  });

  it('still treats an unidentified line with no period as prior billing', async () => {
    const env = world({ handBuilt: {} });
    env.invoices.push({
      ...draftInvoice('in_noperiod'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      amount_due: 40,
      total: 40,
      lines: { data: [{ id: 'il_none', amount: 40 }], has_more: false },
    } as unknown as Stripe.Invoice);
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'stripe_already_invoiced' });
  });

  it('surfaces the review-write failure after a freeze', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_open_fee'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 120000,
      total: 120000,
      lines: {
        data: [{ id: 'il_open_fee', amount: 120000, period: { start, end } }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    env.blockMismatchWrites = true;
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: 'in_cycle_sub_new',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
  });

  it('does not treat a metered usage line as prior billing on a late release', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        terms: { ...request().terms, overageEnabled: true, overageCentsPerTbMonth: '12' },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied.ok).toBe(true);
    const stored = await storedConversion(env, preview.backendConversionId);
    const start = Math.floor(Date.parse('2026-12-15T07:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push({
      ...draftInvoice('in_usage_cycle'),
      status: 'open',
      customer: CUSTOMER,
      subscription: stored.stripeSubscriptionId,
      parent: { subscription_details: { subscription: stored.stripeSubscriptionId } },
      billing_reason: 'subscription_cycle',
      amount_due: 400,
      total: 400,
      lines: {
        data: [
          {
            id: 'il_usage',
            amount: 400,
            description: 'Storage usage',
            period: { start, end },
            pricing: { price_details: { price: stored.meteredPriceId } },
            parent: {
              subscription_item_details: { subscription_item: stored.meteredSubscriptionItemId },
            },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release' });
  });

  it('refuses another covering fee draft before finalizing the release', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    env.invoices.push(otherFeeDraft(stored.stripeSubscriptionId, stored.feePriceId));
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_already_exists',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.finalizeInvoice')).toStrictEqual([]);
  });

  it('releases when a credited fee sits in another period', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    const start = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-03-01T15:00:00.000Z') / 1000);
    env.invoices.push({
      ...draftInvoice('in_later'),
      customer: CUSTOMER,
      subscription: stored.stripeSubscriptionId,
      parent: { subscription_details: { subscription: stored.stripeSubscriptionId } },
      amount_due: 0,
      total: 0,
      lines: {
        data: [
          {
            id: 'il_later_fee',
            amount: 100,
            description: 'Later fee',
            period: { start, end },
            pricing: { price_details: { price: stored.feePriceId } },
          },
          {
            id: 'il_later_credit',
            amount: -100,
            description: 'credit',
            period: { start, end },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release' });
  });

  it('refuses another covering fee draft that appears before the release is paid', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    const finalize = env.deps.stripe.invoices.finalizeInvoice.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.finalizeInvoice = async (id, params) => {
      env.invoices.push(otherFeeDraft(stored.stripeSubscriptionId, stored.feePriceId));
      return finalize(id, params);
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_already_exists',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('replays a resolve after the billing row and subscription change', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    const row = env.row();
    row.subscriptionId = 'sub_changed';
    row.billingMode = 'contract';
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({ ...row, pk: `ORG#${ORG}`, sk: 'SUBSCRIPTION' }),
      }),
    );
    const created = env.subscription('sub_new');
    if (created) created.status = 'canceled';
    let reads = 0;
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (...args) => {
      reads += 1;
      return retrieve(...args);
    };
    const repeated = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: 'sub_changed',
        liveBillingMode: 'contract',
        liveStatus: 'canceled',
      },
      env.deps,
    );
    expect(repeated.residual).toStrictEqual(resolved.residual);
    expect(reads).toBe(0);
    await expect(
      resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'supersede',
          liveSubscriptionId: null,
          liveBillingMode: null,
          liveStatus: null,
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'resolve_not_failed' });
  });

  it('replays a resolve that found the subscription after a lost checkpoint', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: 'sub_new',
        liveBillingMode: null,
        liveStatus: 'active',
      },
      env.deps,
    );
    expect(resolved).toMatchObject({
      ok: true,
      action: 'resolve',
      state: 'abandoned',
      stripeSubscriptionId: 'sub_new',
    });
    const row = env.row();
    row.subscriptionId = 'sub_other';
    row.billingMode = 'contract';
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall({ ...row, pk: `ORG#${ORG}`, sk: 'SUBSCRIPTION' }),
      }),
    );
    let reads = 0;
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (...args) => {
      reads += 1;
      return retrieve(...args);
    };
    const repeated = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: null,
        liveBillingMode: 'self_serve',
        liveStatus: 'canceled',
      },
      env.deps,
    );
    expect(repeated).toStrictEqual(resolved);
    expect(reads).toBe(0);
  });

  it('refuses a default that is no longer the card set_customer_card stored', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.deps.failAtStep = 'set_customer_card';
    await applyContractConversion(applyOf(preview), env.deps);
    env.customer.invoice_settings = {
      ...env.customer.invoice_settings,
      default_payment_method: 'pm_saved',
    };
    env.deps.failAtStep = undefined;
    await expect(applyContractConversion(applyOf(preview, 2), env.deps)).rejects.toMatchObject({
      code: 'card_changed',
    });

    const proven = world();
    const provenPreview = await previewContractConversion(request(), proven.deps);
    await rememberSavedCard(proven, provenPreview.backendConversionId, 'pm_saved');
    proven.deps.failAtStep = 'reassert_tenants';
    await applyContractConversion(applyOf(provenPreview), proven.deps);
    proven.customer.invoice_settings = {
      ...proven.customer.invoice_settings,
      default_payment_method: null,
    };
    proven.deps.failAtStep = undefined;
    await expect(
      applyContractConversion(applyOf(provenPreview, 2), proven.deps),
    ).rejects.toMatchObject({ code: 'card_changed' });
  });

  it('recovers a lost checkpoint after set_customer_card stored its intent', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.failSaveOnStep = 'set_customer_card';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    const cardUpdates = () =>
      env.calls.filter((call) => {
        const params = call.args[1];
        return (
          call.name === 'customers.update' &&
          typeof params === 'object' &&
          params !== null &&
          'invoice_settings' in params
        );
      });
    expect(cardUpdates()).toHaveLength(1);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({ ok: true });
    expect(cardUpdates()).toHaveLength(1);
  });

  it('refuses a legacy default source even when the stored intent matches', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.failSaveOnStep = 'set_customer_card';
    await applyContractConversion(applyOf(preview), env.deps);
    env.customer.invoice_settings = {
      ...env.customer.invoice_settings,
      default_payment_method: 'pm_saved',
    };
    env.customer.default_source = 'src_legacy';
    const updates = env.calls.filter((call) => {
      const params = call.args[1];
      return (
        call.name === 'customers.update' &&
        typeof params === 'object' &&
        params !== null &&
        'invoice_settings' in params
      );
    }).length;
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'legacy_card_source',
      message: expect.stringContaining('Remove that source'),
    });
    expect(
      env.calls.filter((call) => {
        const params = call.args[1];
        return (
          call.name === 'customers.update' &&
          typeof params === 'object' &&
          params !== null &&
          'invoice_settings' in params
        );
      }),
    ).toHaveLength(updates);
  });

  it('uses the stored version when the card intent is already present', async () => {
    const env = world({ card: null });
    env.cardIntentPresent = true;
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    expect(env.versionConflicts).toBe(0);
    expect(
      env.calls.filter((call) => {
        const params = call.args[1];
        return (
          call.name === 'customers.update' &&
          typeof params === 'object' &&
          params !== null &&
          'invoice_settings' in params
        );
      }),
    ).toHaveLength(1);
  });

  it('refuses release when the live card is no longer the proven default', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.customer.invoice_settings = {
      ...env.customer.invoice_settings,
      default_payment_method: 'pm_other',
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'card_changed',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('refuses an unconfirmed winner and completes a confirm the worker already stored', async () => {
    const unconfirmed = world();
    const preview = await previewContractConversion(request(), unconfirmed.deps);
    unconfirmed.conflictUnconfirmedOnce = true;
    const lost = await applyContractConversion(applyOf(preview), unconfirmed.deps);
    expect(lost).toMatchObject({ ok: false, code: 'invoice_not_held' });

    const confirmed = world();
    const again = await previewContractConversion(request(), confirmed.deps);
    confirmed.loseConfirmOnce = true;
    const applied = await applyContractConversion(applyOf(again), confirmed.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub' } });
  });

  it('refreshes a pending review when the live amount differs', async () => {
    const reviewed = await heldMismatch();
    const stub = reviewed.env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 9;
    stub.total = 9;
    stub.currency = 'usd';
    const liveLine = stub.lines?.data[0];
    if (liveLine) liveLine.amount = 9;
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'review_refreshed' });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      review: 'pending',
      amountCents: '9',
      invoiceId: 'in_stub',
      currency: 'usd',
      dueDate: null,
      lines: [{ description: 'wrong', amountCents: '9' }],
    });
    expect(stored.invoiceMismatch?.lineFingerprint).toEqual(expect.any(String));
    expect(stored.invoiceMismatch?.snapshotDigest).toEqual(expect.any(String));
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_other',
          reviewedAmountCents: '9',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_changed' });
    const released = await releaseFirstInvoice(
      await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
        review: 'release',
        invoiceId: 'in_stub',
        reviewedAmountCents: '9',
      }),
      reviewed.env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', invoiceId: 'in_stub' });
  });

  it('refreshes a pending review when the lines change at the same amount', async () => {
    const reviewed = await heldMismatch();
    const stub = reviewed.env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    const liveLine = stub.lines?.data[0];
    if (liveLine) liveLine.description = 'also wrong';
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'review_refreshed' });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      review: 'pending',
      amountCents: '1',
      lines: [{ description: 'also wrong', amountCents: '1' }],
    });
    const released = await releaseFirstInvoice(
      await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
        review: 'release',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      reviewed.env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', invoiceId: 'in_stub' });
  });

  it('refuses a review digest that is not the stored invoice', async () => {
    const reviewed = await heldMismatch();
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
          reviewedDigest: 'not-the-invoice',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'review_changed' });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.invoiceMismatch?.review).toBe('pending');
  });

  it('refuses a pending review conflict when the lines differ at the same amount', async () => {
    const reviewed = await heldMismatch();
    reviewed.env.conflictMismatchLines = true;
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: reviewed.preview.backendConversionId,
          invoiceId: 'in_stub',
        },
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      amountCents: '1',
      lines: [{ description: 'other', amountCents: '1' }],
    });
  });

  it('returns the hold and the pending review digest', async () => {
    const reviewed = await heldMismatch();
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: reviewed.preview.backendConversionId },
      reviewed.env.deps,
    );
    expect(status).toMatchObject({
      invoiceHeld: true,
      awaitingCycle: false,
      holdSnapshot: {
        invoiceId: 'in_stub',
        status: 'draft',
        autoAdvance: false,
        amountCents: '65806',
        readAt: NOW.toISOString(),
      },
    });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.changedHoldObservation?.invoice.amountCents).toBe('1');
    expect(status.pendingReviewDigest).toEqual(expect.any(String));
  });

  it('creates the December stub when the only draft is a November fee with a credit', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const november = {
      start: Math.floor(Date.parse('2026-11-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push({
      ...draftInvoice('in_november'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      auto_advance: true,
      amount_due: 49000,
      total: 49000,
      lines: {
        data: [
          {
            id: 'il_november',
            amount: 50000,
            description: 'November fee',
            period: november,
            pricing: { price_details: { price: 'price_base' } },
            parent: { subscription_item_details: { subscription_item: 'si_base' } },
          },
          { id: 'il_credit', amount: -1000, description: 'credit', period: november },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub' } });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_november'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_november')?.auto_advance).toBe(true);
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_november')?.metadata?.filone_conversion_id,
    ).toBeUndefined();
  });

  it('selects the empty stub when a November fee draft sits beside it', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const november = {
      start: Math.floor(Date.parse('2026-11-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push(
      {
        ...draftInvoice('in_november'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        auto_advance: true,
        amount_due: 49000,
        total: 49000,
        lines: {
          data: [
            {
              id: 'il_november',
              amount: 50000,
              description: 'November fee',
              period: november,
              pricing: { price_details: { price: 'price_base' } },
            },
            { id: 'il_credit', amount: -1000, description: 'credit', period: november },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_empty'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        auto_advance: true,
        amount_due: 0,
        total: 0,
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_empty' } });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_november'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_november')?.auto_advance).toBe(true);
  });

  it('refuses an adopted stub cycle whose fee is hidden by a credit', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    const period = {
      start: Math.floor(Date.parse(stored.material.charges.firstInvoice.periodStart) / 1000),
      end: Math.floor(Date.parse(stored.material.charges.firstInvoice.periodEnd) / 1000),
    };
    env.invoices.push({
      ...draftInvoice('in_cycle'),
      billing_reason: 'subscription_cycle',
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      auto_advance: true,
      amount_due: 49000,
      total: 49000,
      lines: {
        data: [
          {
            id: 'il_fee',
            amount: 50000,
            description: 'fee',
            period,
            pricing: { price_details: { price: stored.feePriceId ?? 'price_base' } },
            parent: {
              subscription_item_details: {
                subscription_item: stored.feeSubscriptionItemId ?? 'si_base',
              },
            },
          },
          { id: 'il_credit', amount: -1000, description: 'credit' },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_cycle'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle')?.auto_advance).toBe(true);
  });

  it('freezes the owned cycle when a foreign invoice is in the same listing', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const cycle = cycleDraftForCreate(start, end, 120000);
    delete (cycle as { subscription?: unknown }).subscription;
    cycle.parent = {
      subscription_details: { subscription: { id: 'sub_new' } },
    } as unknown as Stripe.Invoice['parent'];
    env.invoices.push(cycle, {
      ...draftInvoice('in_foreign'),
      customer: CUSTOMER,
      auto_advance: true,
      metadata: { filone_conversion_id: 'cc_other' },
      parent: {
        subscription_details: { subscription: { id: 'sub_new' } },
      },
      lines: {
        data: [{ id: 'il_foreign', amount: 10, description: 'other work' }],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: false,
      invoiceId: 'in_cycle_sub_new',
      alert: 'invoice_already_exists',
    });
    const owned = env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new');
    expect(owned?.auto_advance).toBe(false);
    expect(owned?.metadata?.filone_invoice_role).toBeUndefined();
    expect(env.invoices.find((invoice) => invoice.id === 'in_foreign')?.auto_advance).toBe(true);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_foreign'),
    ).toStrictEqual([]);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      review: 'pending',
      invoiceId: 'in_cycle_sub_new',
      reason: 'invoice_already_exists',
    });
  });

  it('does not freeze a related draft whose fresh read lost the fee line', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const record = await storedConversion(env, preview.backendConversionId);
    const subscriptionId = record.stripeSubscriptionId ?? '';
    const period = {
      start: Math.floor(Date.parse(record.material.charges.firstInvoice.periodStart) / 1000),
      end: Math.floor(Date.parse(record.material.charges.firstInvoice.periodEnd) / 1000),
    };
    const claimed = {
      ...draftInvoice('in_claimed'),
      customer: CUSTOMER,
      subscription: subscriptionId,
      parent: { subscription_details: { subscription: subscriptionId } },
      auto_advance: true,
      lines: {
        data: [
          {
            id: 'il_claimed',
            amount: 100,
            description: 'fee',
            period,
            pricing: { price_details: { price: 'price_fee' } },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice;
    env.invoices.push(claimed, {
      ...draftInvoice('in_fading'),
      customer: CUSTOMER,
      subscription: subscriptionId,
      parent: { subscription_details: { subscription: subscriptionId } },
      auto_advance: true,
      amount_due: 100,
      total: 100,
      lines: {
        data: [
          {
            id: 'il_fading',
            amount: 100,
            description: 'fee',
            period,
            pricing: { price_details: { price: 'price_fee' } },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    const seen = new Set<string>();
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_fading') return invoice;
      if (seen.has(id)) {
        return {
          ...invoice,
          lines: {
            data: [{ id: 'il_fading', amount: 100, description: 'usage', period }],
            has_more: false,
          },
        } as Stripe.Invoice;
      }
      seen.add(id);
      return invoice;
    };
    const frozen = await freezeBlockedClaim(
      record,
      claimed,
      new ContractConversionRefused(
        'invoice_already_exists',
        'A manual invoice already covers the approved first period.',
      ),
      env.deps,
    );
    expect(frozen).toBe(true);
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_fading'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_fading')?.auto_advance).toBe(true);
  });

  it('freezes the owned cycle when a foreign paid invoice already covers the period', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const cycle = cycleDraftForCreate(start, end, 120000);
    delete (cycle as { subscription?: unknown }).subscription;
    cycle.parent = {
      subscription_details: { subscription: { id: 'sub_new' } },
    } as unknown as Stripe.Invoice['parent'];
    env.invoices.push(cycle, foreignCoveringInvoice('in_foreign_paid', 'paid', start, end));
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({
      ok: true,
      held: false,
      invoiceId: 'in_cycle_sub_new',
      alert: 'invoice_already_exists',
    });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.metadata
        ?.filone_invoice_role,
    ).toBeUndefined();
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_foreign_paid')?.metadata,
    ).toMatchObject({ filone_conversion_id: 'cc_other' });
    expect(
      env.calls.filter(
        (call) => call.name === 'invoices.update' && call.args[0] === 'in_foreign_paid',
      ),
    ).toStrictEqual([]);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({
      review: 'pending',
      invoiceId: 'in_cycle_sub_new',
      reason: 'invoice_already_exists',
    });
  });

  it('freezes the owned cycle when an ordinary overlap and a foreign draft are both listed', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const cycle = cycleDraftForCreate(start, end, 120000);
    delete (cycle as { subscription?: unknown }).subscription;
    cycle.parent = {
      subscription_details: { subscription: { id: 'sub_new' } },
    } as unknown as Stripe.Invoice['parent'];
    env.invoices.push(
      cycle,
      {
        ...draftInvoice('in_open_cover'),
        status: 'open',
        customer: CUSTOMER,
        subscription: 'sub_new',
        parent: { subscription_details: { subscription: 'sub_new' } },
        auto_advance: true,
        amount_due: 120000,
        total: 120000,
        lines: {
          data: [
            {
              id: 'il_open',
              amount: 120000,
              description: 'already billed',
              period: { start, end },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
      {
        ...draftInvoice('in_foreign'),
        customer: CUSTOMER,
        auto_advance: true,
        metadata: { filone_conversion_id: 'cc_other' },
        parent: { subscription_details: { subscription: { id: 'sub_new' } } },
        lines: {
          data: [{ id: 'il_foreign', amount: 10, description: 'other work' }],
          has_more: false,
        },
      } as unknown as Stripe.Invoice,
    );
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ held: false, alert: 'invoice_already_exists' });
    expect(env.invoices.find((invoice) => invoice.id === 'in_cycle_sub_new')?.auto_advance).toBe(
      false,
    );
    expect(env.invoices.find((invoice) => invoice.id === 'in_foreign')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_open_cover')?.auto_advance).toBe(true);
    expect(
      env.calls.filter(
        (call) =>
          call.name === 'invoices.update' &&
          (call.args[0] === 'in_foreign' || call.args[0] === 'in_open_cover'),
      ),
    ).toStrictEqual([]);
  });

  it('does not tag an empty draft that is a November draft before the update', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    const november = {
      start: Math.floor(Date.parse('2026-11-01T15:00:00.000Z') / 1000),
      end: Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
    };
    env.invoices.push({
      ...draftInvoice('in_empty'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      auto_advance: true,
      amount_due: 0,
      total: 0,
      lines: { data: [], has_more: false },
    } as unknown as Stripe.Invoice);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    let revalidated = false;
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_empty') return invoice;
      // Selection before the tag sees an empty draft and chooses it. The
      // retrieve immediately before the update, and every read after it, sees
      // the November lines.
      const stack = new Error().stack ?? '';
      const beforeWrite = stack.includes('holdAdoptedDraft') && !stack.includes('draftNotes');
      if (beforeWrite) revalidated = true;
      if (!revalidated) return invoice;
      return {
        ...invoice,
        amount_due: 49000,
        total: 49000,
        lines: {
          data: [
            {
              id: 'il_november',
              amount: 50000,
              description: 'November fee',
              period: november,
              pricing: { price_details: { price: 'price_base' } },
              parent: { subscription_item_details: { subscription_item: 'si_base' } },
            },
            { id: 'il_credit', amount: -1000, description: 'credit', period: november },
          ],
          has_more: false,
        },
      } as Stripe.Invoice;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(revalidated).toBe(true);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_stub' },
    });
    expect(
      env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_empty'),
    ).toStrictEqual([]);
    expect(env.invoices.find((invoice) => invoice.id === 'in_empty')?.auto_advance).toBe(true);
    expect(
      env.invoices.find((invoice) => invoice.id === 'in_empty')?.metadata?.filone_conversion_id,
    ).toBeUndefined();
  });

  it('does not freeze a related draft identified only by metadata or a missing period', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const record = await storedConversion(env, preview.backendConversionId);
    const subscriptionId = record.stripeSubscriptionId ?? '';
    const period = {
      start: Math.floor(Date.parse(record.material.charges.firstInvoice.periodStart) / 1000),
      end: Math.floor(Date.parse(record.material.charges.firstInvoice.periodEnd) / 1000),
    };
    const claimed = feeDraft('in_claimed', subscriptionId, period, {
      pricing: { price_details: { price: 'price_fee' } },
    });
    env.invoices.push(
      claimed,
      feeDraft('in_meta', subscriptionId, period, {
        metadata: { filone_conversion_id: record.conversionId },
        parent: {
          type: 'invoice_item_details',
          invoice_item_details: { invoice_item: 'ii_other' },
        },
      }),
      feeDraft('in_noperiod', subscriptionId, undefined, {
        pricing: { price_details: { price: 'price_fee' } },
      }),
    );
    const frozen = await freezeBlockedClaim(
      record,
      claimed,
      new ContractConversionRefused(
        'invoice_already_exists',
        'A manual invoice already covers the approved first period.',
      ),
      env.deps,
    );
    expect(frozen).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_claimed')?.auto_advance).toBe(false);
    expect(env.invoices.find((invoice) => invoice.id === 'in_meta')?.auto_advance).toBe(true);
    expect(env.invoices.find((invoice) => invoice.id === 'in_noperiod')?.auto_advance).toBe(true);
    expect(
      env.calls.filter(
        (call) =>
          call.name === 'invoices.update' &&
          (call.args[0] === 'in_meta' || call.args[0] === 'in_noperiod'),
      ),
    ).toStrictEqual([]);
  });

  it('finishes a zero-cent stub when confirm fails after the fee line', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        terms: { ...request().terms, amountCents: '1', billingCadence: 'annual' },
      }),
      env.deps,
    );
    env.failConfirmOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'hold_first_invoice' });
    expect(env.invoices.find((invoice) => invoice.id === 'in_stub')?.amount_due).toBe(0);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub', amountCents: '0' } });
  });

  it('claims the stub without waiting and releases only a confirmed snapshot', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const claim = ddb.commandCalls(UpdateItemCommand).find((call) => {
      const expression = call.args[0].input.UpdateExpression ?? '';
      return expression.includes('firstInvoice') && !expression.includes('invoiceHeld');
    });
    const claimed = unmarshall(claim?.args[0].input.ExpressionAttributeValues ?? {});
    expect(claimed[':invoice']).toMatchObject({ id: 'in_stub', waitingForRelease: false });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.firstInvoice?.waitingForRelease).toBe(true);
    expect(stored.invoiceHeld).toBe(true);
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
        }),
        UpdateExpression: 'SET holdSnapshot = :snapshot',
        ExpressionAttributeValues: marshall({
          ':snapshot': { ...stored.holdSnapshot, amountCents: '1' },
        }),
      }),
    );
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('refuses a paid invoice when has_more is not boolean', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (!params?.expand || !invoice.payments) return invoice;
      const payments = { ...invoice.payments } as { has_more?: unknown };
      delete payments.has_more;
      return { ...invoice, payments } as Stripe.Invoice;
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('refuses a later payment page when has_more is not boolean', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (!params?.expand || !invoice.payments) return invoice;
      return { ...invoice, payments: { ...invoice.payments, has_more: true } } as Stripe.Invoice;
    };
    env.deps.stripe.invoices.listPayments = async () =>
      ({ data: [{ id: 'py_more', status: 'paid' }], has_more: 'yes' }) as unknown as Awaited<
        ReturnType<ConversionStripe['invoices']['listPayments']>
      >;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('rechecks the meter interval before holding the first invoice on recovery', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnStep = 'meter_postcheck';
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    const created = env.subscription('sub_new');
    const meter = created?.items?.data.find(
      (item) => item.price?.recurring?.usage_type === 'metered',
    );
    if (meter?.price?.recurring) meter.price.recurring.interval_count = 3;
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview), env.deps);
    expect(retried).toMatchObject({
      ok: false,
      code: 'subscription_changed',
      step: 'hold_first_invoice',
      message: expect.stringContaining('meter_interval_count'),
    });
  });

  it('reads the clock immediately before sending an emailed invoice', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      throw new Error('stripe unavailable');
    };
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toThrow('stripe unavailable');
    env.deps.clock = () => new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
    await expect(
      releaseFirstInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(1);
  });

  it('refuses a customer default that changes between the two card reads', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    let stableReads = 0;
    env.deps.stripe.customers.retrieve = async () => {
      const stack = new Error().stack ?? '';
      if (!stack.includes('stableCustomerDefault')) return env.customer;
      stableReads += 1;
      if (stableReads === 2) {
        return {
          ...env.customer,
          invoice_settings: { default_payment_method: 'pm_other' },
        } as Stripe.Customer;
      }
      return env.customer;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied, `stable reads ${stableReads}`).toMatchObject({
      ok: false,
      code: 'card_changed',
      step: 'set_customer_card',
    });
    expect(env.customer.invoice_settings?.default_payment_method).toBe('pm_any');
  });

  it('refuses release when the subscription has a legacy default source', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const created = env.subscription('sub_new');
    if (created) created.default_source = 'src_old';
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'legacy_card_source',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('refuses a close replay whose audit time does not match the close', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.applyEnabled = false;
    const { closeContractConversion } = await import('./contract-conversion-apply.ts');
    const input = {
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      actor: { id: 'requester-1' },
    };
    const closed = await closeContractConversion(input, env.deps);
    expect(closed).toMatchObject({ ok: true, state: 'closed' });
    const repeated = await closeContractConversion(input, env.deps);
    expect(repeated).toStrictEqual(closed);
    const id = preview.backendConversionId;
    const sk = `CONTRACT_AUDIT#${id}#close#0#closed#close-${id}-0`;
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: 'BillingTable',
        Key: marshall({ pk: `ORG#${ORG}`, sk }),
        UpdateExpression: 'SET at = :at',
        ExpressionAttributeValues: marshall({ ':at': '2020-01-01T00:00:00.000Z' }),
      }),
    );
    await expect(closeContractConversion(input, env.deps)).rejects.toMatchObject({
      code: 'not_safe_to_close',
    });
  });

  it('refuses a resolve replay whose audit time does not match the resolve', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const input = {
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      actor: { id: 'approver-1' },
      disposition: 'abandon' as const,
      liveSubscriptionId: null,
      liveBillingMode: null,
      liveStatus: null,
    };
    const resolved = await resolveContractConversion(input, env.deps);
    const repeated = await resolveContractConversion(input, env.deps);
    expect(repeated.residual).toStrictEqual(resolved.residual);
    const id = preview.backendConversionId;
    const sk = `CONTRACT_AUDIT#${id}#resolve#1#abandoned#resolve-${id}-1-abandoned`;
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: 'BillingTable',
        Key: marshall({ pk: `ORG#${ORG}`, sk }),
        UpdateExpression: 'SET at = :at',
        ExpressionAttributeValues: marshall({ ':at': '2020-01-01T00:00:00.000Z' }),
      }),
    );
    await expect(resolveContractConversion(input, env.deps)).rejects.toMatchObject({
      code: 'resolve_not_failed',
    });
  });

  it('does not put a confirmed hold back to waiting when apply saves again', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    env.workerConfirmsHold = true;
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceHeld).toBe(true);
    expect(stored.awaitingCycle).toBe(false);
    const waitingWrites = ddb
      .commandCalls(UpdateItemCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.ExpressionAttributeValues?.[':awaitingCycle']?.BOOL === true);
    expect(waitingWrites).toHaveLength(1);
    expect(waitingWrites[0]?.ConditionExpression).toContain('attribute_not_exists(#invoiceHeld)');
  });

  it('refreshes a pending review stored before the digest was a hash', async () => {
    const reviewed = await heldMismatch();
    const storedBefore = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    const mismatch = storedBefore.invoiceMismatch;
    if (!mismatch) throw new Error('missing review');
    await reviewed.env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: reviewed.env.deps.billingTableName,
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${reviewed.preview.backendConversionId}`,
        }),
        UpdateExpression: 'SET invoiceMismatch = :mismatch',
        ExpressionAttributeValues: marshall({
          ':mismatch': { ...mismatch, snapshotDigest: 'in_stub|usd\nil_fee|1' },
        }),
      }),
    );
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
        }),
        reviewed.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'review_refreshed' });
    const stored = await storedConversion(reviewed.env, reviewed.preview.backendConversionId);
    expect(stored.invoiceMismatch?.snapshotDigest).toMatch(/^[0-9a-f]{64}$/);
    const released = await releaseFirstInvoice(
      await reviewedRelease(reviewed.env, reviewed.preview.backendConversionId, {
        review: 'release',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
      }),
      reviewed.env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', invoiceId: 'in_stub' });
  });

  async function adoptedStub() {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    return { env, preview, stub };
  }

  async function heldMismatch() {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(adoptRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ description: 'wrong', amount: 1, price: { id: 'price_base' } }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    return { env, preview };
  }
});

function overageMetered(): Stripe.SubscriptionItem {
  return {
    id: 'si_meter',
    quantity: 1,
    price: {
      id: 'price_overage',
      currency: 'usd',
      billing_scheme: 'tiered',
      tiers_mode: 'graduated',
      recurring: { interval: 'month', interval_count: 1, usage_type: 'metered', meter: METER },
      tiers: [
        { up_to: includedUnits('10'), unit_amount: 0, flat_amount: 0 },
        { up_to: null, unit_amount_decimal: '12', flat_amount: 0 },
      ],
    },
  } as unknown as Stripe.SubscriptionItem;
}

function compRequest(overrides: Record<string, unknown> = {}) {
  const terms = overrides.terms;
  return request({
    mode: 'adopt',
    firstPeriod: 'comp',
    signingDate: '2026-12-15',
    ...overrides,
    terms: {
      ...request().terms,
      contractStartDate: '2027-01-01',
      stripeSubscriptionId: 'sub_handbuilt',
      proration: 'none',
      overageEnabled: true,
      ...(terms && typeof terms === 'object' ? terms : {}),
    },
  });
}

function compCycle(id: string, period: { start: number; end: number }): Stripe.Invoice {
  return {
    ...draftInvoice(id),
    customer: CUSTOMER,
    subscription: 'sub_handbuilt',
    billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: 'sub_handbuilt' } },
    amount_due: 120000,
    total: 120000,
    currency: 'usd',
    lines: {
      data: [
        {
          id: 'il_fee',
          amount: 120000,
          description: 'Contract fee for the month',
          period,
          pricing: { price_details: { price: 'price_base' } },
          parent: { subscription_item_details: { subscription_item: 'si_base' } },
        },
        {
          id: 'il_meter',
          amount: 0,
          description: 'Storage usage',
          period,
          pricing: { price_details: { price: 'price_overage' } },
          parent: { subscription_item_details: { subscription_item: 'si_meter' } },
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function matchingStubLines(amount: number): Stripe.Invoice['lines'] {
  const period = {
    start: Math.floor(Date.parse('2026-12-15T07:00:00.000Z') / 1000),
    end: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
  };
  return {
    data: [
      {
        id: 'il_fee',
        amount,
        period,
        pricing: { price_details: { price: 'price_base' } },
        parent: { subscription_item_details: { subscription_item: 'si_base' } },
      },
      {
        id: 'il_meter',
        amount: 0,
        period,
        pricing: { price_details: { price: 'price_meter' } },
        parent: { subscription_item_details: { subscription_item: 'si_meter' } },
      },
    ],
    has_more: false,
  } as unknown as Stripe.Invoice['lines'];
}

async function unfrozenStub() {
  const env = world();
  const preview = await previewContractConversion(request(), env.deps);
  await applyContractConversion(applyOf(preview), env.deps);
  await env.deps.dynamo.send(
    new UpdateItemCommand({
      TableName: 'BillingTable',
      Key: marshall({ pk: `ORG#${ORG}`, sk: `CONTRACT_CONVERSION#${preview.backendConversionId}` }),
      UpdateExpression: 'SET invoiceHeld = :held',
      ExpressionAttributeValues: marshall({ ':held': false }),
    }),
  );
  return {
    env,
    preview,
    updates: env.calls.filter((call) => call.name === 'invoices.update').length,
  };
}

async function uncertainSend() {
  const env = world();
  const preview = await previewContractConversion(
    request({
      billingEmail: 'ap@example.com',
      terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
    }),
    env.deps,
  );
  await applyContractConversion(applyOf(preview), env.deps);
  env.deps.stripe.invoices.sendInvoice = async () => {
    throw new Error('stripe unavailable');
  };
  await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
    'stripe unavailable',
  );
  return { env, preview };
}

async function reviewedRelease(
  env: World,
  conversionId: string,
  input: {
    review: 'release' | 'reject';
    invoiceId: string;
    reviewedAmountCents: string;
    reviewedDigest?: string;
  },
) {
  const stored = await storedConversion(env, conversionId);
  return {
    orgId: ORG,
    backendConversionId: conversionId,
    actor: { id: 'approver-1' },
    review: input.review,
    invoiceId: input.invoiceId,
    reviewedAmountCents: input.reviewedAmountCents,
    reviewedDigest:
      input.reviewedDigest ?? stored.invoiceMismatch?.snapshotDigest ?? 'missing-digest',
  };
}

async function storedConversion(env: World, conversionId: string) {
  const { conversionStore } = await import('./contract-conversion-record.ts');
  const record = await conversionStore(env.deps.dynamo, env.deps.billingTableName).get(
    ORG,
    conversionId,
  );
  if (!record) throw new Error('missing conversion');
  return record;
}

async function saveConversion(env: World, record: Awaited<ReturnType<typeof storedConversion>>) {
  const { conversionStore } = await import('./contract-conversion-record.ts');
  await conversionStore(env.deps.dynamo, env.deps.billingTableName).save(record);
}

async function holdLease(env: World, conversionId: string): Promise<void> {
  await env.deps.dynamo.send(
    new UpdateItemCommand({
      TableName: env.deps.billingTableName,
      Key: marshall({ pk: `ORG#${ORG}`, sk: 'CONTRACT_CONVERSION_LEASE' }),
      UpdateExpression: 'SET conversionId = :id',
      ExpressionAttributeValues: marshall({ ':id': conversionId }),
    }),
  );
}

function cycleInvoice(id: string, description: string, amount = 65806): Stripe.Invoice {
  return {
    ...draftInvoice(id),
    customer: CUSTOMER,
    subscription: 'sub_handbuilt',
    auto_advance: true,
    amount_due: amount,
    currency: 'usd',
    metadata: {},
    parent: { subscription_details: { subscription: 'sub_handbuilt' } },
    lines: {
      data: [
        {
          description,
          amount,
          price: { id: 'price_base' },
          subscription_item: 'si_base',
        },
        {
          description: 'Included usage',
          amount: 0,
          price: { id: 'price_meter', recurring: { usage_type: 'metered' } },
          subscription_item: 'si_meter',
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function paidLikeStripe(id: string, method: string | undefined): Stripe.Invoice {
  return {
    id,
    status: 'paid',
    amount_due: 65806,
    amount_paid: 65806,
    amount_remaining: 0,
    total: 65806,
    default_payment_method: null,
    payments: {
      data: [
        {
          id: `py_${id}`,
          status: 'paid',
          amount_paid: 65806,
          payment: {
            payment_intent: {
              id: `pi_${id}`,
              status: 'succeeded',
              amount_received: 65806,
              payment_method: method ?? null,
            },
          },
        },
      ],
      has_more: false,
    },
  } as Stripe.Invoice;
}

function stampPaid(env: World, id: string, method: string | undefined): Stripe.Invoice {
  const paid = paidLikeStripe(id, method);
  const found = env.invoices.find((invoice) => invoice.id === id);
  if (found) {
    found.status = 'paid';
    found.amount_due = 65806;
    found.amount_paid = 65806;
    found.amount_remaining = 0;
    found.total = 65806;
    found.default_payment_method = null;
    found.payments = paid.payments;
  }
  return found ?? paid;
}

function otherFeeDraft(subscriptionId: string | undefined, priceId: string | undefined) {
  const start = Math.floor(Date.parse('2026-12-15T07:00:00.000Z') / 1000);
  const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
  return {
    ...draftInvoice('in_other_fee'),
    customer: CUSTOMER,
    subscription: subscriptionId,
    parent: { subscription_details: { subscription: subscriptionId } },
    amount_due: 100,
    total: 100,
    lines: {
      data: [
        {
          id: 'il_other_fee',
          amount: 100,
          description: 'Another fee',
          period: { start, end },
          pricing: { price_details: { price: priceId } },
        },
      ],
      has_more: false,
    },
  } as unknown as Stripe.Invoice;
}

function releaseOf(conversionId: string, deps: ContractConversionDeps) {
  return releaseFirstInvoice(
    { orgId: ORG, backendConversionId: conversionId, actor: { id: 'approver-1' } },
    deps,
  );
}

interface SentCommand {
  Item?: { sk?: { S?: string } };
  TransactItems?: {
    Update?: { ExpressionAttributeValues?: Record<string, { S?: string }> };
  }[];
}

function auditKey(prefix: string): string {
  const found = ddb
    .commandCalls(PutItemCommand)
    .map((call) => call.args[0].input.Item?.sk?.S)
    .find((sk) => sk?.startsWith(prefix));
  if (!found) throw new Error(`missing audit ${prefix}`);
  return found;
}

function commandInput(call: { args: readonly unknown[] }): SentCommand {
  const command = call.args[0] as { input?: SentCommand };
  return command.input ?? {};
}

async function markInvoiceReleased(env: World, conversionId: string): Promise<void> {
  const key = marshall({ pk: `ORG#${ORG}`, sk: `CONTRACT_CONVERSION#${conversionId}` });
  const got = await env.deps.dynamo.send(
    new GetItemCommand({ TableName: 'BillingTable', Key: key, ConsistentRead: true }),
  );
  const record = unmarshall(got.Item ?? {});
  const firstInvoice = record.firstInvoice as { waitingForRelease?: boolean };
  firstInvoice.waitingForRelease = false;
  await env.deps.dynamo.send(
    new PutItemCommand({
      TableName: 'BillingTable',
      Item: marshall({ ...record, firstInvoice }, { removeUndefinedValues: true }),
    }),
  );
}

async function rememberSavedCard(
  env: World,
  conversionId: string,
  paymentMethodId: string,
): Promise<void> {
  const key = marshall({ pk: `ORG#${ORG}`, sk: `CONTRACT_CONVERSION#${conversionId}` });
  const got = await env.deps.dynamo.send(
    new GetItemCommand({ TableName: 'BillingTable', Key: key, ConsistentRead: true }),
  );
  const record = unmarshall(got.Item ?? {});
  await env.deps.dynamo.send(
    new PutItemCommand({
      TableName: 'BillingTable',
      Item: marshall(
        { ...record, cardPaymentMethodId: paymentMethodId },
        { removeUndefinedValues: true },
      ),
    }),
  );
}

function metadataMode(call: { args: unknown[] }): string | undefined {
  const params = call.args[1];
  if (typeof params !== 'object' || params === null || !('metadata' in params)) return undefined;
  const metadata = params.metadata;
  if (typeof metadata !== 'object' || metadata === null || !('billing_mode' in metadata))
    return undefined;
  return String(metadata.billing_mode);
}

function emailOf(call: { args: unknown[] }): string | undefined {
  const params = call.args[1];
  if (typeof params !== 'object' || params === null || !('email' in params)) return undefined;
  return typeof params.email === 'string' ? params.email : undefined;
}

function isSuccess(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'ok' in result && result.ok === true;
}

describe('round 18', () => {
  const cardValues = ['pm_any', 'pm_other', null] as const;
  const cardOrders = cardValues.flatMap((first) =>
    cardValues.flatMap((second) =>
      cardValues.map((third) => ({
        label: [first, second, third].map((value) => value ?? 'none').join(','),
        reads: [first, second, third] as const,
        approved: first === 'pm_any' && second === 'pm_any' && third === 'pm_any',
      })),
    ),
  );

  it.each(cardOrders)(
    'compares the customer default $label with the approved default',
    async ({ reads, approved }) => {
      const env = world();
      const preview = await previewContractConversion(request(), env.deps);
      let stableReads = 0;
      env.deps.stripe.customers.retrieve = async () => {
        const stack = new Error().stack ?? '';
        if (!stack.includes('stableCustomerDefault')) return env.customer;
        const method = reads[stableReads];
        stableReads += 1;
        return {
          ...env.customer,
          default_source: null,
          invoice_settings: { default_payment_method: method },
        } as Stripe.Customer;
      };
      const applied = await applyContractConversion(applyOf(preview), env.deps);
      if (approved) {
        expect(applied, reads.join(',')).toMatchObject({ ok: true });
        return;
      }
      expect(applied, reads.join(',')).toMatchObject({
        ok: false,
        code: 'card_changed',
        step: 'set_customer_card',
      });
      expect(
        env.calls.filter((call) => {
          const params = call.args[1];
          return (
            call.name === 'customers.update' &&
            typeof params === 'object' &&
            params !== null &&
            'invoice_settings' in params
          );
        }),
      ).toStrictEqual([]);
    },
  );

  it('refuses a deleted customer during the three default reads', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    let stableReads = 0;
    env.deps.stripe.customers.retrieve = async () => {
      const stack = new Error().stack ?? '';
      if (!stack.includes('stableCustomerDefault')) return env.customer;
      stableReads += 1;
      if (stableReads === 3) return { id: CUSTOMER, deleted: true } as Stripe.DeletedCustomer;
      return env.customer;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'card_changed', step: 'set_customer_card' });
  });

  it('refuses a legacy source that appears during the three default reads', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    let stableReads = 0;
    env.deps.stripe.customers.retrieve = async () => {
      const stack = new Error().stack ?? '';
      if (!stack.includes('stableCustomerDefault')) return env.customer;
      stableReads += 1;
      if (stableReads === 3)
        return { ...env.customer, default_source: 'src_new' } as Stripe.Customer;
      return env.customer;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'legacy_card_source',
      step: 'set_customer_card',
    });
  });

  it('does not record the card as proven when the read after update differs', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const update = env.deps.stripe.customers.update.bind(env.deps.stripe.customers);
    let updated = false;
    env.deps.stripe.customers.update = async (id, params) => {
      if (params && typeof params === 'object' && 'invoice_settings' in params) updated = true;
      return update(id, params);
    };
    env.deps.stripe.customers.retrieve = async () => {
      if (!updated) return env.customer;
      return {
        ...env.customer,
        invoice_settings: { default_payment_method: 'pm_other' },
      } as Stripe.Customer;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'card_changed', step: 'set_customer_card' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.provenCardPaymentMethodId).toBeUndefined();
  });

  it.each(['empty', 'manual', 'partial', 'marker'] as const)(
    'does not tag a full-period draft that is %s immediately before the update',
    async (shape) => {
      const env = world();
      env.deps.now = new Date('2027-01-01T14:00:00.000Z');
      const preview = await previewContractConversion(fiveHundredRequest(), env.deps);
      const applied = await applyContractConversion(applyOf(preview), env.deps);
      expect(applied).toMatchObject({ ok: true });
      const start = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
      const end = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
      const cycle = cycleDraftForCreate(start, end, 50000);
      env.invoices.push(cycle);
      env.deps.now = new Date('2027-01-01T15:00:00.000Z');
      const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
      env.deps.stripe.invoices.retrieve = async (id, params) => {
        const invoice = await retrieve(id, params);
        if (id !== 'in_cycle_sub_new') return invoice;
        if (!(new Error().stack ?? '').includes('revalidateDraftForWrite')) return invoice;
        if (shape === 'empty') {
          return {
            ...invoice,
            lines: { data: [], has_more: false },
            amount_due: 0,
            total: 0,
          } as unknown as Stripe.Invoice;
        }
        if (shape === 'manual') return { ...invoice, billing_reason: 'manual' };
        if (shape === 'partial') {
          const line = invoice.lines?.data[0];
          return {
            ...invoice,
            lines: {
              data: [{ ...line, period: { start, end: start + 86_400 } }],
              has_more: false,
            },
          } as unknown as Stripe.Invoice;
        }
        return {
          ...invoice,
          metadata: { filone_conversion_id: preview.backendConversionId },
          lines: {
            data: [{ id: 'il_mark', amount: 50000, description: 'marker' }],
            has_more: false,
          },
        } as unknown as Stripe.Invoice;
      };
      await expect(
        holdContractInvoice(
          {
            orgId: ORG,
            backendConversionId: preview.backendConversionId,
            invoiceId: 'in_cycle_sub_new',
          },
          env.deps,
        ),
      ).rejects.toMatchObject({ code: 'invoice_not_held' });
      expect(cycle.metadata?.filone_conversion_id).toBeUndefined();
      expect(cycle.auto_advance).toBe(true);
    },
  );

  it('holds a credited exact-period cycle again four minutes later at the original audit time', async () => {
    const held = await holdCreditedCycle(1000, 49000);
    expect(held.result).toMatchObject({ ok: true, held: true, alert: 'amount' });
    const id = held.preview.backendConversionId;
    const digest = invoiceSnapshotDigest(held.invoice, [...(held.invoice.lines?.data ?? [])]);
    const sk = `CONTRACT_AUDIT#${id}#hold#1#mismatch#hold-in_cycle_sub_new-amount-${digest}`;
    const key = marshall({ pk: `ORG#${ORG}`, sk });
    const first = await held.env.deps.dynamo.send(
      new GetItemCommand({ TableName: 'BillingTable', Key: key, ConsistentRead: true }),
    );
    const original = unmarshall(first.Item ?? {}).at;
    held.env.deps.now = new Date(held.env.deps.now.getTime() + 4 * 60 * 1000);
    const again = await holdContractInvoice(
      { orgId: ORG, backendConversionId: id, invoiceId: 'in_cycle_sub_new' },
      held.env.deps,
    );
    expect(again).toMatchObject({ ok: true, held: true, alert: 'amount' });
    const second = await held.env.deps.dynamo.send(
      new GetItemCommand({ TableName: 'BillingTable', Key: key, ConsistentRead: true }),
    );
    expect(unmarshall(second.Item ?? {}).at).toBe(original);
  });

  it('refuses release when the live draft lines no longer match the stored hold', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    const line = stub?.lines?.data[0];
    if (!stub || !line) throw new Error('missing stub line');
    line.amount = 1;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    const after = await storedConversion(env, preview.backendConversionId);
    expect(after.holdSnapshot?.snapshotDigest).toBe(before.holdSnapshot?.snapshotDigest);
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('does not replace a confirmed snapshot with a different digest for the same invoice', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    const digest = stored.holdSnapshot?.snapshotDigest;
    if (!stored.firstInvoice) throw new Error('missing invoice');
    const { conversionStore } = await import('./contract-conversion-record.ts');
    const saved = await conversionStore(env.deps.dynamo, env.deps.billingTableName).confirmHold({
      orgId: ORG,
      conversionId: preview.backendConversionId,
      invoice: stored.firstInvoice,
      holdSnapshot: stored.holdSnapshot
        ? { ...stored.holdSnapshot, snapshotDigest: 'c'.repeat(64), amountCents: '1' }
        : undefined,
      version: stored.version,
    });
    expect(saved).toBe(false);
    const after = await storedConversion(env, preview.backendConversionId);
    expect(after.holdSnapshot?.snapshotDigest).toBe(digest);
    expect(after.holdSnapshot?.amountCents).toBe(stored.holdSnapshot?.amountCents);
  });

  it('refuses a same-invoice winner whose stored snapshot disagrees with the fresh draft', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.conflictSameInvoiceOnce = true;
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.holdSnapshot?.snapshotDigest).toBe('b'.repeat(64));
  });

  it.each(['foreign', 'hidden'] as const)(
    'does not create a stub when the selected draft is newly %s',
    async (shape) => {
      const env = world({ handBuilt: {} });
      const preview = await previewContractConversion(
        request({
          mode: 'adopt',
          terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
        }),
        env.deps,
      );
      const start = Math.floor(Date.parse(preview.firstInvoice.periodStart) / 1000);
      const end = Math.floor(Date.parse(preview.firstInvoice.periodEnd) / 1000);
      env.invoices.push({
        ...draftInvoice('in_empty'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        auto_advance: true,
        amount_due: 0,
        total: 0,
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice);
      const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
      let revalidated = false;
      env.deps.stripe.invoices.retrieve = async (id, params) => {
        const invoice = await retrieve(id, params);
        if (id !== 'in_empty') return invoice;
        const stack = new Error().stack ?? '';
        if (stack.includes('holdAdoptedDraft') && !stack.includes('draftNotes')) revalidated = true;
        if (!revalidated) return invoice;
        if (shape === 'foreign') {
          return { ...invoice, metadata: { filone_conversion_id: 'cc_other' } } as Stripe.Invoice;
        }
        return {
          ...invoice,
          lines: {
            data: [
              {
                id: 'il_hidden',
                amount: 0,
                description: 'Hidden fee',
                period: { start, end },
                pricing: { price_details: { price: 'price_base' } },
                parent: { subscription_item_details: { subscription_item: 'si_base' } },
              },
            ],
            has_more: false,
          },
        } as Stripe.Invoice;
      };
      const applied = await applyContractConversion(applyOf(preview), env.deps);
      expect(revalidated).toBe(true);
      expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
      expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    },
  );

  it('fails the blocked freeze when the draft is not held on the read back', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const record = await storedConversion(env, preview.backendConversionId);
    const period = {
      start: Math.floor(Date.parse(record.material.charges.firstInvoice.periodStart) / 1000),
      end: Math.floor(Date.parse(record.material.charges.firstInvoice.periodEnd) / 1000),
    };
    const claimed = feeDraft('in_claimed', record.stripeSubscriptionId ?? '', period, {
      pricing: { price_details: { price: 'price_fee' } },
    });
    env.invoices.push(claimed);
    const update = env.deps.stripe.invoices.update.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.update = async (id, params) => {
      const updated = await update(id, params);
      if (id === 'in_claimed') claimed.auto_advance = true;
      return updated;
    };
    await expect(
      freezeBlockedClaim(
        record,
        claimed,
        new ContractConversionRefused('invoice_already_exists', 'A covering invoice is open.'),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
    expect(claimed.auto_advance).toBe(true);
  });

  it('rechecks an adopted subscription before the last hold step', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (id, params) => {
      const found = await retrieve(id, params);
      if (!(new Error().stack ?? '').includes('holdFirstInvoice')) return found;
      return { ...found, collection_method: 'send_invoice' };
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'adopt_shape_mismatch',
      step: 'hold_first_invoice',
    });
  });

  it('returns the residual a concurrent resolve stored', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    env.plantResolveWinner = { note: 'winner residual' };
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const input = {
      orgId: ORG,
      backendConversionId: preview.backendConversionId,
      actor: { id: 'approver-1' },
      disposition: 'abandon' as const,
      liveSubscriptionId: null,
      liveBillingMode: null,
      liveStatus: null,
    };
    const resolved = await resolveContractConversion(input, env.deps);
    expect(resolved.residual.note).toBe('winner residual');
    const again = await resolveContractConversion(
      { ...input, liveStatus: 'active', liveSubscriptionId: 'sub_other' },
      env.deps,
    );
    expect(again.residual).toStrictEqual(resolved.residual);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.resolveResidual?.note).toBe('winner residual');
  });

  it('releases a zero-cent card stub without a payment', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, amountCents: '1', billingCadence: 'annual' } }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { amountCents: '0' } });
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, invoiceId: 'in_stub' });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('sends a zero-cent emailed stub without a payment', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          amountCents: '1',
          billingCadence: 'annual',
          collectionMethod: 'send_invoice',
          daysUntilDue: 30,
        },
        billingEmail: 'billing@example.com',
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { amountCents: '0' } });
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, invoiceId: 'in_stub' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(1);
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('refuses a zero invoice that already has a payment', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, amountCents: '1', billingCadence: 'annual' } }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.payments = {
      data: [{ id: 'py_stub', status: 'paid', amount_paid: 0, payment: {} }],
      has_more: false,
    } as unknown as Stripe.Invoice['payments'];
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('refuses release when the fresh clock is past the claim lease', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    env.deps.clock = () => new Date(env.deps.now.getTime() + 3 * 60 * 1000);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('finishes a checkpointed stub whose fee line is marked before the item id is stored', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({ terms: { ...request().terms, amountCents: '1', billingCadence: 'annual' } }),
      env.deps,
    );
    env.failConfirmOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'hold_first_invoice' });
    await env.deps.dynamo.send(
      new UpdateItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
        }),
        UpdateExpression: 'REMOVE feeInvoiceItemId',
      }),
    );
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub', amountCents: '0' } });
  });

  it('refuses a created subscription when item pages are not a complete list', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (id, params) => {
      const found = await retrieve(id, params);
      if (id !== 'sub_new' || !found.items) return found;
      return {
        ...found,
        items: { ...found.items, has_more: 'yes' },
      } as unknown as Stripe.Subscription;
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'subscription_changed',
      message: expect.stringContaining('could not be read'),
    });
  });

  it('refuses a created subscription when the next item page is empty', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (id, params) => {
      const found = await retrieve(id, params);
      if (id !== 'sub_new' || !found.items) return found;
      return { ...found, items: { ...found.items, has_more: true } };
    };
    const list = env.deps.stripe.subscriptionItems.list.bind(env.deps.stripe.subscriptionItems);
    env.deps.stripe.subscriptionItems.list = async (params) => {
      if (params.subscription !== 'sub_new') return list(params);
      return { data: [], has_more: true };
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'subscription_changed' });
  });

  it('refuses a created subscription when an item cursor repeats', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const retrieve = env.deps.stripe.subscriptions.retrieve.bind(env.deps.stripe.subscriptions);
    env.deps.stripe.subscriptions.retrieve = async (id, params) => {
      const found = await retrieve(id, params);
      if (id !== 'sub_new' || !found.items) return found;
      return { ...found, items: { ...found.items, has_more: true } };
    };
    const list = env.deps.stripe.subscriptionItems.list.bind(env.deps.stripe.subscriptionItems);
    env.deps.stripe.subscriptionItems.list = async (params) => {
      if (params.subscription !== 'sub_new') return list(params);
      return { data: [licensed()], has_more: true };
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'subscription_changed' });
  });

  it('returns metered tiers only when the expand asks for them', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        terms: { ...request().terms, overageEnabled: true, overageCentsPerTbMonth: '12' },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const bare = await env.deps.stripe.subscriptions.retrieve('sub_new');
    const expanded = await env.deps.stripe.subscriptions.retrieve('sub_new', {
      expand: ['items.data.price.tiers'],
    });
    const bareMeter = bare.items?.data.find(
      (item) => item.price?.recurring?.usage_type === 'metered',
    );
    const expandedMeter = expanded.items?.data.find(
      (item) => item.price?.recurring?.usage_type === 'metered',
    );
    expect(bareMeter?.price?.tiers).toBeUndefined();
    expect(expandedMeter?.price?.tiers?.length).toBeGreaterThan(0);
  });

  const boundaryTimes = [
    {
      at: '2026-12-01T15:00:00.000Z',
      kind: 'full_period' as const,
      anchor: '2026-12-01T15:00:00.000Z',
      end: '2027-12-01',
      stubDays: 0,
    },
    {
      at: '2026-12-01T15:00:00.001Z',
      kind: 'stub' as const,
      anchor: '2027-01-01T15:00:00.000Z',
      end: '2028-01-01',
      stubDays: 31,
    },
    {
      at: '2026-12-01T15:00:00.999Z',
      kind: 'stub' as const,
      anchor: '2027-01-01T15:00:00.000Z',
      end: '2028-01-01',
      stubDays: 31,
    },
    {
      at: '2026-12-01T15:00:01.000Z',
      kind: 'stub' as const,
      anchor: '2027-01-01T15:00:00.000Z',
      end: '2028-01-01',
      stubDays: 31,
    },
  ];

  it.each(
    boundaryTimes.flatMap((time) => ['monthly', 'annual'].map((cadence) => ({ ...time, cadence }))),
  )(
    'keeps the 08:00 Phoenix boundary for a $cadence contract at $at',
    async ({ at, kind, anchor, end, stubDays, cadence }) => {
      const env = world({ now: new Date(at) });
      const preview = await dispatchContractConversion(
        {
          action: 'preview',
          ...request({
            terms: {
              ...request().terms,
              billingCadence: cadence,
              contractStartDate: '2026-12-01',
              contractEndDate: end,
            },
          }),
        },
        env.deps,
      );
      expect(preview).toMatchObject({
        ok: true,
        action: 'preview',
        firstInvoiceKind: kind,
        anchorAt: anchor,
        stubDays,
      });
    },
  );

  it.each(['empty', 'comped fee', 'usage'] as const)(
    'holds Lot Radio’s January invoice once when December is $shape',
    async (shape) => {
      const fee = licensed();
      if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
      const env = world({
        handBuilt: { items: { data: [fee, overageMetered()] } },
        compAllowlist: ['any-org:sub_handbuilt'],
      });
      const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
      const decemberStart = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
      const december =
        shape === 'empty'
          ? {
              ...draftInvoice('in_dec'),
              amount_due: 0,
              total: 0,
              auto_advance: true,
              customer: CUSTOMER,
              subscription: 'sub_handbuilt',
              lines: { data: [], has_more: false },
            }
          : {
              ...draftInvoice('in_dec'),
              amount_due: 0,
              total: 0,
              auto_advance: true,
              customer: CUSTOMER,
              subscription: 'sub_handbuilt',
              parent: { subscription_details: { subscription: 'sub_handbuilt' } },
              lines: {
                data: [
                  shape === 'comped fee'
                    ? {
                        id: 'il_comp',
                        amount: 0,
                        description: 'Comped month',
                        period: { start: decemberStart, end: anchor },
                        pricing: { price_details: { price: 'price_base' } },
                        parent: { subscription_item_details: { subscription_item: 'si_base' } },
                      }
                    : {
                        id: 'il_usage',
                        amount: 0,
                        description: 'Storage usage',
                        period: { start: decemberStart, end: anchor },
                        pricing: { price_details: { price: 'price_overage' } },
                      },
                ],
                has_more: false,
              },
            };
      env.invoices.push(december as unknown as Stripe.Invoice);
      const january = compCycle('in_jan', {
        start: anchor,
        end: Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000),
      });
      january.amount_due = 50000;
      january.total = 50000;
      january.auto_advance = true;
      const lines = january.lines?.data ?? [];
      if (lines[0]) lines[0].amount = 50000;
      env.invoices.push(january);
      const preview = await dispatchContractConversion(
        {
          action: 'preview',
          ...compRequest({
            signingDate: '2026-12-22',
            terms: {
              ...compRequest().terms,
              amountCents: '50000',
              overageCentsPerTbMonth: '12000',
            },
          }),
        },
        env.deps,
      );
      expect(preview).toMatchObject({
        ok: true,
        comped: { from: '2026-12-22', through: '2026-12-31', days: 10 },
        firstInvoice: { amountCents: '50000' },
      });
      if (!isSuccess(preview) || !('backendPreviewHash' in preview)) {
        throw new Error('preview failed');
      }
      const applied = await dispatchContractConversion(
        { action: 'apply', ...applyOf(preview) },
        env.deps,
      );
      expect(applied).toMatchObject({
        ok: true,
        firstInvoice: { id: 'in_jan', amountCents: '50000', waitingForRelease: true },
      });
      expect(env.calls.filter((call) => call.name === 'invoiceItems.create')).toStrictEqual([]);
      expect(
        env.calls.filter((call) => call.name === 'invoices.update' && call.args[0] === 'in_dec'),
      ).toStrictEqual([]);
      expect(env.invoices.find((invoice) => invoice.id === 'in_dec')?.auto_advance).toBe(true);
    },
  );
});

describe('round 19', () => {
  it('does not hold a full-period draft owned by another conversion', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const cycle = cycleDraftForCreate(
      Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      120000,
    );
    cycle.metadata = { filone_conversion_id: 'cc_other' };
    env.invoices.push(cycle);
    const { draftQualifiesForHold } = await import('./contract-conversion-invoice-preflight.ts');
    const stored = await storedConversion(env, preview.backendConversionId);
    const lines = [...(cycle.lines?.data ?? [])];
    expect(draftQualifiesForHold(cycle, lines, stored)).toBe(false);
    cycle.metadata = { filone_conversion_id: stored.conversionId };
    expect(draftQualifiesForHold(cycle, lines, stored)).toBe(true);
    cycle.metadata = { filone_conversion_id: 'cc_other' };
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: 'in_cycle_sub_new',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
    expect(cycle.auto_advance).toBe(true);
    expect(cycle.metadata?.filone_invoice_role).toBeUndefined();
  });

  it('does not hold a cycle whose only fee is a manual invoice item', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const cycle = cycleDraftForCreate(
      Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      120000,
    );
    const line = cycle.lines?.data[0];
    if (line) {
      line.parent = {
        invoice_item_details: { invoice_item: 'ii_manual' },
      } as Stripe.InvoiceLineItem['parent'];
    }
    env.invoices.push(cycle);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: false });
    expect(cycle.auto_advance).toBe(true);
  });

  it('does not confirm a cycle whose amount changes on the read back', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const cycle = cycleDraftForCreate(
      Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      120000,
    );
    env.invoices.push(cycle);
    const update = env.deps.stripe.invoices.update.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.update = async (id, params) => {
      const invoice = await update(id, params);
      if (id === 'in_cycle_sub_new') {
        cycle.amount_due = 1;
        cycle.total = 1;
      }
      return invoice;
    };
    await expect(
      holdContractInvoice(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: 'in_cycle_sub_new',
        },
        env.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceHeld).not.toBe(true);
  });

  it('stores a later read beside the confirmed snapshot', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const before = await storedConversion(env, preview.backendConversionId);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    const again = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    expect(again).toMatchObject({ ok: true, held: true, invoiceId: 'in_stub' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.holdSnapshot?.snapshotDigest).toBe(before.holdSnapshot?.snapshotDigest);
    expect(stored.firstInvoice?.releasedAt).toBeUndefined();
    expect(stored.changedHoldObservation).toMatchObject({
      invoice: { id: 'in_stub', waitingForRelease: true, amountCents: '1' },
    });
    expect(stored.firstInvoice?.amountCents).toBe(before.firstInvoice?.amountCents);
  });

  it('does not store a changed observation after the invoice was rejected', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    await env.deps.dynamo.send(
      new PutItemCommand({
        TableName: 'BillingTable',
        Item: marshall(
          {
            pk: `ORG#${ORG}`,
            sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
            ...before,
            invoiceMismatch: {
              review: 'rejected',
              invoiceId: 'in_stub',
              amountCents: '65806',
              approvedAmountCents: '65806',
              currency: 'usd',
              reason: 'amount',
              lines: [],
            },
          },
          { removeUndefinedValues: true },
        ),
      }),
    );
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    await expect(
      holdContractInvoice(
        { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
        env.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.changedHoldObservation).toBeUndefined();
    expect(stored.holdSnapshot?.snapshotDigest).toBe(before.holdSnapshot?.snapshotDigest);
    expect(stored.invoiceMismatch?.review).toBe('rejected');
  });

  it('releases an emailed invoice again after finalize sets due_date', async () => {
    const env = world();
    env.setDueDateOnFinalize = true;
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    let sent = false;
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      if (!sent) {
        sent = true;
        throw new Error('stripe unavailable');
      }
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toThrow(
      'stripe unavailable',
    );
    expect(env.invoices.find((invoice) => invoice.id === 'in_stub')?.due_date).toBeTypeOf('number');
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(2);
  });

  it('sets the approved card on retry when the update crashed after the intent', async () => {
    const env = world({ card: 'pm_prior' });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.failCardUpdateOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, step: 'set_customer_card' });
    expect(env.customer.invoice_settings.default_payment_method).toBe('pm_prior');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.cardSetIntentId).toBe('pm_saved');
    const retried = await applyContractConversion(applyOf(preview, 2), env.deps);
    expect(retried).toMatchObject({ ok: true });
    expect(env.customer.invoice_settings.default_payment_method).toBe('pm_saved');
  });

  it('refuses a live card that is neither the intent nor the approved prior default', async () => {
    const env = world({ card: 'pm_prior' });
    const preview = await previewContractConversion(request(), env.deps);
    await rememberSavedCard(env, preview.backendConversionId, 'pm_saved');
    env.failCardUpdateOnce = true;
    await applyContractConversion(applyOf(preview), env.deps);
    env.customer.invoice_settings.default_payment_method = 'pm_other';
    await expect(applyContractConversion(applyOf(preview, 2), env.deps)).rejects.toMatchObject({
      code: 'card_changed',
    });
    expect(env.customer.invoice_settings.default_payment_method).toBe('pm_other');
  });

  it('refuses a stored resolve when the winner has no operation or audit', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    env.plantResolveWinner = { note: 'unproven residual', omitProof: true };
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    await expect(
      resolveContractConversion(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'abandon',
          liveSubscriptionId: null,
          liveBillingMode: null,
          liveStatus: null,
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'resolve_not_failed' });
  });

  it('returns an already released invoice before reading it again', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    await releaseOf(preview.backendConversionId, env.deps);
    const reads = env.calls.filter((call) => call.name === 'invoices.retrieve').length;
    env.deps.stripe.invoices.retrieve = async () => {
      throw new Error('should not read');
    };
    const again = await releaseOf(preview.backendConversionId, env.deps);
    expect(again).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
    expect(env.calls.filter((call) => call.name === 'invoices.retrieve')).toHaveLength(reads);
  });

  it('keeps an approved correction when collection fails and the retry releases', async () => {
    const held = await holdCreditedCycle(1000, 49000);
    expect(held.result).toMatchObject({ ok: true, held: true });
    const cycle = held.invoice;
    cycle.amount_due = 50000;
    cycle.total = 50000;
    cycle.lines = {
      data: (cycle.lines?.data ?? []).filter((line) => line.id !== 'il_credit'),
      has_more: false,
    } as Stripe.Invoice['lines'];
    held.env.failPayOnce = true;
    await expect(releaseOf(held.preview.backendConversionId, held.env.deps)).rejects.toMatchObject({
      code: 'invoice_unpaid',
    });
    const during = await storedConversion(held.env, held.preview.backendConversionId);
    expect(during.invoiceMismatch).toBeUndefined();
    expect(during.approvedCorrection).toMatchObject({
      invoiceId: 'in_cycle_sub_new',
      amountCents: '50000',
      currency: 'usd',
    });
    const released = await releaseOf(held.preview.backendConversionId, held.env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
  });

  it('keeps the winner audit time when the audit put loses the race', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const winnerAt = '2026-12-01T00:00:00.000Z';
    env.plantAuditWinnerAt = winnerAt;
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release' });
    const audit = await env.deps.dynamo.send(
      new GetItemCommand({
        TableName: 'BillingTable',
        Key: marshall({
          pk: `ORG#${ORG}`,
          sk: auditKey('CONTRACT_AUDIT#cc_any#release#1#released'),
        }),
      }),
    );
    expect(unmarshall(audit.Item ?? {})).toMatchObject({ at: winnerAt, outcome: 'released' });
  });

  it('holds a draft that appears before the stub is created', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    let draftLists = 0;
    const list = env.deps.stripe.invoices.list.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.list = async (params) => {
      if (isDraftQuery(params)) {
        draftLists += 1;
        if (draftLists === 2) {
          env.invoices.push({
            ...draftInvoice('in_late'),
            customer: CUSTOMER,
            subscription: 'sub_handbuilt',
            auto_advance: true,
            amount_due: 0,
            total: 0,
            lines: { data: [], has_more: false },
          } as unknown as Stripe.Invoice);
        }
      }
      return list(params);
    };
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: true,
      firstInvoice: { id: 'in_late', waitingForRelease: true },
    });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
  });

  it('refuses a zero invoice whose monetary fields are missing', async () => {
    const env = world();
    await expect(
      zeroDollarSettlement(
        {
          id: 'in_zero',
          status: 'paid',
          amount_due: 0,
          amount_remaining: 0,
          total: 0,
        } as Stripe.Invoice,
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_amount_mismatch' });
  });

  it('refuses adopt when a subscription item page cannot be read', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    env.emptyItemsPage = true;
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'adopt_shape_mismatch' });
  });

  it('refuses a hand-built subscription that does not have exactly two items', async () => {
    const extra = {
      id: 'si_extra',
      quantity: 1,
      price: { id: 'price_extra', currency: 'usd', unit_amount: 100 },
    } as unknown as Stripe.SubscriptionItem;
    await expect(
      previewContractConversion(
        request({
          mode: 'adopt',
          terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
        }),
        world({ handBuilt: { items: { data: [licensed(), metered(), extra] } } }).deps,
      ),
    ).rejects.toMatchObject({
      code: 'adopt_shape_mismatch',
      message: expect.stringContaining('(items)'),
    });
  });

  it('refuses an expired prepared send before marking it uncertain', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.emailSendState = 'prepared';
    stored.emailSendOperationId = 'send-cc_any-in_stub';
    stored.emailSendPreparedAt = new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString();
    await saveConversion(env, stored);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_send_unreconciled',
    });
    const after = await storedConversion(env, preview.backendConversionId);
    expect(after.emailSendState).toBe('prepared');
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('releases a fully credited reviewed cycle', async () => {
    const held = await holdCreditedCycle(50000, 0);
    expect(held.result).toMatchObject({ ok: true, held: true });
    const stored = await storedConversion(held.env, held.preview.backendConversionId);
    const released = await releaseFirstInvoice(
      {
        orgId: ORG,
        backendConversionId: held.preview.backendConversionId,
        actor: { id: 'approver-1' },
        review: 'release',
        invoiceId: 'in_cycle_sub_new',
        reviewedAmountCents: '0',
        reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
      },
      held.env.deps,
    );
    expect(released).toMatchObject({
      ok: true,
      action: 'release',
      invoiceId: 'in_cycle_sub_new',
      waitingForRelease: false,
    });
  });

  it.each(['empty', 'comped fee', 'usage'] as const)(
    'redelivers Lot Radio’s January invoice once when December is $shape',
    async (shape) => {
      const fee = licensed();
      if (fee.price) fee.price = { ...fee.price, unit_amount: 50000 };
      const env = world({
        now: new Date('2026-12-22T18:00:00.000Z'),
        handBuilt: {
          items: { data: [fee, metered()] },
          collection_method: 'send_invoice',
          days_until_due: 30,
        },
        compAllowlist: ['any-org:sub_handbuilt'],
      });
      const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
      const decemberStart = Math.floor(Date.parse('2026-12-22T15:00:00.000Z') / 1000);
      const december =
        shape === 'empty'
          ? {
              ...draftInvoice('in_dec'),
              amount_due: 0,
              total: 0,
              auto_advance: true,
              customer: CUSTOMER,
              subscription: 'sub_handbuilt',
              lines: { data: [], has_more: false },
            }
          : {
              ...draftInvoice('in_dec'),
              amount_due: 0,
              total: 0,
              auto_advance: true,
              customer: CUSTOMER,
              subscription: 'sub_handbuilt',
              parent: { subscription_details: { subscription: 'sub_handbuilt' } },
              lines: {
                data: [
                  shape === 'comped fee'
                    ? {
                        id: 'il_comp',
                        amount: 0,
                        description: 'Comped month',
                        period: { start: decemberStart, end: anchor },
                        pricing: { price_details: { price: 'price_base' } },
                        parent: { subscription_item_details: { subscription_item: 'si_base' } },
                      }
                    : {
                        id: 'il_usage',
                        amount: 0,
                        description: 'Storage usage',
                        period: { start: decemberStart, end: anchor },
                        pricing: { price_details: { price: 'price_meter' } },
                        parent: { subscription_item_details: { subscription_item: 'si_meter' } },
                      },
                ],
                has_more: false,
              },
            };
      env.invoices.push(december as unknown as Stripe.Invoice);
      const preview = await dispatchContractConversion(
        {
          action: 'preview',
          ...compRequest({
            signingDate: '2026-12-22',
            billingEmail: 'ap@example.com',
            terms: {
              ...compRequest().terms,
              amountCents: '50000',
              overageEnabled: false,
              overageCentsPerTbMonth: null,
              collectionMethod: 'send_invoice',
              daysUntilDue: 30,
            },
          }),
        },
        env.deps,
      );
      expect(preview).toMatchObject({
        ok: true,
        comped: { from: '2026-12-22', through: '2026-12-31', days: 10 },
      });
      if (!isSuccess(preview) || !('backendPreviewHash' in preview)) {
        throw new Error('preview failed');
      }
      const applied = await dispatchContractConversion(
        { action: 'apply', ...applyOf(preview) },
        env.deps,
      );
      expect(applied).toMatchObject({ ok: true, firstInvoice: null });
      expect(env.invoices.find((invoice) => invoice.id === 'in_jan')).toBeUndefined();
      const januaryStart = anchor;
      const februaryStart = Math.floor(Date.parse('2027-02-01T15:00:00.000Z') / 1000);
      env.invoices.push({
        ...draftInvoice('in_jan'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        billing_reason: 'subscription_cycle',
        auto_advance: true,
        amount_due: 50000,
        total: 50000,
        currency: 'usd',
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: {
          data: [
            {
              id: 'il_jan',
              amount: 50000,
              description: 'Contract fee',
              period: { start: januaryStart, end: februaryStart },
              pricing: { price_details: { price: 'price_base' } },
              parent: { subscription_item_details: { subscription_item: 'si_base' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice);
      env.deps.applyEnabled = false;
      env.failInvoiceRetrieveOnce = true;
      await expect(
        dispatchContractConversion(
          {
            action: 'hold_invoice',
            orgId: ORG,
            backendConversionId: preview.backendConversionId,
            invoiceId: 'in_jan',
          },
          env.deps,
        ),
      ).rejects.toThrow('invoice retrieve failed');
      const held = await dispatchContractConversion(
        {
          action: 'hold_invoice',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: 'in_jan',
        },
        env.deps,
      );
      expect(held).toMatchObject({
        ok: true,
        held: true,
        invoiceId: 'in_jan',
      });
      env.deps.applyEnabled = true;
      const released = await dispatchContractConversion(
        {
          action: 'release',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      );
      expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
      expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(1);
      const marchStart = Math.floor(Date.parse('2027-03-01T15:00:00.000Z') / 1000);
      env.invoices.push({
        ...draftInvoice('in_feb'),
        customer: CUSTOMER,
        subscription: 'sub_handbuilt',
        billing_reason: 'subscription_cycle',
        auto_advance: true,
        amount_due: 50000,
        total: 50000,
        parent: { subscription_details: { subscription: 'sub_handbuilt' } },
        lines: {
          data: [
            {
              id: 'il_feb',
              amount: 50000,
              description: 'Contract fee',
              period: { start: februaryStart, end: marchStart },
              pricing: { price_details: { price: 'price_base' } },
              parent: { subscription_item_details: { subscription_item: 'si_base' } },
            },
          ],
          has_more: false,
        },
      } as unknown as Stripe.Invoice);
      const february = await dispatchContractConversion(
        {
          action: 'hold_invoice',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          invoiceId: 'in_feb',
        },
        env.deps,
      );
      expect(february).toMatchObject({ ok: true, held: false, invoiceId: 'in_feb' });
      expect(env.invoices.find((invoice) => invoice.id === 'in_feb')?.auto_advance).toBe(true);
      expect(env.invoices.find((invoice) => invoice.id === 'in_dec')?.auto_advance).toBe(true);
    },
  );

  const decisionTimes = [
    {
      at: '2026-12-01T15:00:00.000Z',
      kind: 'full_period' as const,
      end: '2027-12-01',
      monthly: '120000',
      annual: '120000',
    },
    {
      at: '2026-12-01T15:00:00.001Z',
      kind: 'stub' as const,
      end: '2028-01-01',
      monthly: '120000',
      annual: '10000',
    },
    {
      at: '2026-12-01T15:00:00.999Z',
      kind: 'stub' as const,
      end: '2028-01-01',
      monthly: '120000',
      annual: '10000',
    },
    {
      at: '2026-12-01T15:00:01.000Z',
      kind: 'stub' as const,
      end: '2028-01-01',
      monthly: '120000',
      annual: '10000',
    },
  ];

  it.each(
    decisionTimes.flatMap((time) =>
      (['monthly', 'annual'] as const).map((cadence) => ({ ...time, cadence })),
    ),
  )(
    'releases the Decision 40 amount for a $cadence contract at $at',
    async ({ at, kind, end, cadence, monthly, annual }) => {
      const amount = cadence === 'annual' ? annual : monthly;
      const env = world({ now: new Date(at) });
      const preview = await dispatchContractConversion(
        {
          action: 'preview',
          ...request({
            terms: {
              ...request().terms,
              billingCadence: cadence,
              contractStartDate: '2026-12-01',
              contractEndDate: end,
            },
          }),
        },
        env.deps,
      );
      expect(preview).toMatchObject({
        ok: true,
        firstInvoiceKind: kind,
        firstInvoice: { amountCents: amount },
        ...(kind === 'stub' ? { stubDays: 31 } : { stubDays: 0 }),
      });
      if (!isSuccess(preview) || !('backendPreviewHash' in preview)) {
        throw new Error('preview failed');
      }
      const applied = await dispatchContractConversion(
        { action: 'apply', ...applyOf(preview) },
        env.deps,
      );
      expect(applied).toMatchObject({ ok: true });
      if (kind === 'stub') {
        expect(applied).toMatchObject({
          firstInvoice: { amountCents: amount, waitingForRelease: true },
        });
        expect(env.calls).toContainEqual(
          expect.objectContaining({
            name: 'invoiceItems.create',
            args: [
              expect.objectContaining({
                amount: Number(amount),
                description: expect.stringContaining('31/31 days'),
              }),
              expect.anything(),
            ],
          }),
        );
      } else {
        expect(applied).toMatchObject({ firstInvoice: null });
        env.invoices.push(
          cycleDraftForCreate(
            Math.floor(Date.parse(preview.firstInvoice.periodStart) / 1000),
            Math.floor(Date.parse(preview.firstInvoice.periodEnd) / 1000),
            Number(amount),
          ),
        );
        const held = await dispatchContractConversion(
          {
            action: 'hold_invoice',
            orgId: ORG,
            backendConversionId: preview.backendConversionId,
            invoiceId: 'in_cycle_sub_new',
          },
          env.deps,
        );
        expect(held).toMatchObject({ ok: true, held: true, invoiceId: 'in_cycle_sub_new' });
      }
      const released = await dispatchContractConversion(
        {
          action: 'release',
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
        },
        env.deps,
      );
      expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
      const stored = await storedConversion(env, preview.backendConversionId);
      expect(stored.firstInvoice).toMatchObject({
        amountCents: amount,
        waitingForRelease: false,
      });
    },
  );
});

describe('round 20', () => {
  it('does not update a cycle another conversion marks during the claim', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    const cycle = cycleDraftForCreate(
      Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000),
      Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      120000,
    );
    env.invoices.push(cycle);
    env.markDuringClaim = true;
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
    expect(
      env.calls.filter(
        (call) => call.name === 'invoices.update' && call.args[0] === 'in_cycle_sub_new',
      ),
    ).toStrictEqual([]);
  });

  it.each(['quantity', 'price', 'item'] as const)(
    'does not confirm a stub when the read back changes %s',
    async (kind) => {
      const env = world();
      let sawLines = false;
      const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
      env.deps.stripe.invoices.retrieve = async (id, params) => {
        const invoice = await retrieve(id, params);
        const lines = invoice.lines?.data ?? [];
        if (id !== 'in_stub' || lines.length === 0) return invoice;
        if (!sawLines) {
          sawLines = true;
          return invoice;
        }
        const [first, ...rest] = lines;
        if (!first) return invoice;
        return {
          ...invoice,
          lines: { data: [changedLine(first, kind), ...rest], has_more: false },
        } as Stripe.Invoice;
      };
      const applied = await applyContractConversion(
        applyOf(await previewContractConversion(request(), env.deps)),
        env.deps,
      );
      expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
    },
  );

  it('refuses a manual invoice item that replaces a held cycle', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          amountCents: '50000',
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const cycle = cycleDraftForCreate(start, end, 49000);
    env.invoices.push(cycle);
    const held = await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(held).toMatchObject({ ok: true, held: true });
    const line = cycle.lines?.data[0];
    if (!line) throw new Error('missing cycle line');
    line.amount = 50000;
    line.parent = {
      type: 'invoice_item_details',
      invoice_item_details: { invoice_item: 'ii_manual' },
    } as Stripe.InvoiceLineItem['parent'];
    cycle.amount_due = 50000;
    cycle.total = 50000;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.approvedCorrection).toBeUndefined();
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('refuses a reject after pay when the release finish was lost', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ id: 'il_wrong', description: 'wrong', amount: 1 }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    const pending = await storedConversion(env, preview.backendConversionId);
    env.failFinishReleaseOnce = true;
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'release',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
          reviewedDigest: pending.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toHaveLength(1);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
          reviewedDigest: pending.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch?.review).toBe('pending');
    expect(stored.releasedAt).toBeUndefined();
  });

  it('releases a reviewed emailed invoice again after finalize sets due_date', async () => {
    const env = world();
    env.setDueDateOnFinalize = true;
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ id: 'il_wrong', description: 'wrong', amount: 1 }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    const pending = await storedConversion(env, preview.backendConversionId);
    let sent = false;
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      if (!sent) {
        sent = true;
        throw new Error('stripe unavailable');
      }
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    const review = {
      review: 'release' as const,
      invoiceId: 'in_stub',
      reviewedAmountCents: '1',
      reviewedDigest: pending.invoiceMismatch?.snapshotDigest,
    };
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, review),
        env.deps,
      ),
    ).rejects.toThrow('stripe unavailable');
    expect(env.invoices.find((invoice) => invoice.id === 'in_stub')?.due_date).toBeTypeOf('number');
    const released = await releaseFirstInvoice(
      await reviewedRelease(env, preview.backendConversionId, review),
      env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
  });

  it('reconciles an expired prepared send and then sends once', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.emailSendState = 'prepared';
    stored.emailSendOperationId = 'send-cc_any-in_stub';
    stored.emailSendPreparedAt = new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString();
    await saveConversion(env, stored);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_send_unreconciled',
    });
    const reconciled = await reconcileEmailSend(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'retry',
        evidence: 'events showed no invoice.sent',
      },
      env.deps,
    );
    expect(reconciled).toMatchObject({
      ok: true,
      action: 'reconcile_send',
      emailSendState: 'prepared',
    });
    const released = await releaseOf(preview.backendConversionId, env.deps);
    expect(released).toMatchObject({ ok: true, action: 'release' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toHaveLength(1);
  });

  it('gives a changed hold with the same amount a review and shows it', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    before.approvedCorrection = {
      invoiceId: 'in_stub',
      amountCents: '1',
      currency: 'usd',
      lineFingerprint: 'old',
      snapshotDigest: 'a'.repeat(64),
    };
    await putConversion(env, before);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    const line = stub?.lines?.data[0];
    if (!stub || !line) throw new Error('missing stub line');
    line.quantity = 3;
    const again = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    expect(again).toMatchObject({ ok: true, held: true, alert: 'changed' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.approvedCorrection).toBeUndefined();
    expect(stored.invoiceMismatch).toMatchObject({ review: 'pending', reason: 'changed' });
    expect(stored.holdSnapshot?.readAt).toBe(before.holdSnapshot?.readAt);
    const status = await statusContractConversion(
      { orgId: ORG, backendConversionId: preview.backendConversionId },
      env.deps,
    );
    expect(status.changedHold).toMatchObject({ invoiceId: 'in_stub', amountCents: '65806' });
    expect(status.pendingReviewDigest).toBe(stored.invoiceMismatch?.snapshotDigest);
  });

  it('keeps the original snapshot when the same hold is confirmed again', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    if (!before.firstInvoice) throw new Error('missing invoice');
    before.firstInvoice = { ...before.firstInvoice, paymentStatus: 'unpaid' };
    await putConversion(env, before);
    const again = await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    expect(again).toMatchObject({ ok: true, held: true, invoiceId: 'in_stub' });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.holdSnapshot?.readAt).toBe(before.holdSnapshot?.readAt);
    expect(stored.firstInvoice?.paymentStatus).toBe('unpaid');
    expect(stored.changedHoldObservation).toBeUndefined();
    expect(stored.version).toBe(before.version);
  });

  it('does not replace a newer hold observation with an older one', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    if (!before.firstInvoice || !before.holdSnapshot) throw new Error('missing hold');
    before.changedHoldObservation = {
      invoice: before.firstInvoice,
      holdSnapshot: { ...before.holdSnapshot, readAt: '2027-06-01T00:00:00.000Z' },
      version: before.version,
    };
    await putConversion(env, before);
    const line = env.invoices.find((invoice) => invoice.id === 'in_stub')?.lines?.data[0];
    if (!line) throw new Error('missing line');
    line.quantity = 9;
    await expect(
      holdContractInvoice(
        { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
        env.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.changedHoldObservation?.holdSnapshot.readAt).toBe('2027-06-01T00:00:00.000Z');
  });

  it('refuses a payment page that repeats an earlier cursor', async () => {
    const env = world();
    const invoice = {
      id: 'in_pay',
      payments: {
        data: [{ id: 'py_a', status: 'paid', amount_paid: 1, payment: {} }],
        has_more: true,
      },
    } as unknown as Stripe.Invoice;
    env.deps.stripe.invoices.listPayments = async (_id, params) => {
      expect(params?.starting_after).toBe('py_a');
      return {
        data: [
          { id: 'py_b', status: 'paid', amount_paid: 1, payment: {} },
          { id: 'py_a', status: 'paid', amount_paid: 1, payment: {} },
        ],
        has_more: false,
      };
    };
    await expect(allPayments(invoice, env.deps)).rejects.toMatchObject({
      code: 'invoice_amount_mismatch',
    });
  });

  it('does not treat an empty send-event continuation as unsent', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.emailSendState = 'prepared';
    stored.emailSendOperationId = 'send-cc_any-in_stub';
    stored.emailSendPreparedAt = new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString();
    await saveConversion(env, stored);
    const created = Math.floor((NOW.getTime() - 25 * 60 * 60 * 1000) / 1000);
    env.eventPages = [
      {
        data: [
          {
            id: 'evt_other',
            type: 'invoice.sent',
            created,
            data: { object: { id: 'in_other' } },
          },
        ],
        has_more: true,
      },
      { data: [], has_more: false },
    ];
    await expect(
      reconcileEmailSend(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'retry',
          evidence: 'looked at events',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('holds a newly tagged first draft instead of creating another', async () => {
    const env = world();
    let draftLists = 0;
    const list = env.deps.stripe.invoices.list.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.list = async (params) => {
      const page = await list(params);
      if (!isDraftQuery(params)) return page;
      draftLists += 1;
      if (draftLists < 2) return page;
      const tagged = {
        ...draftInvoice('in_tagged'),
        customer: CUSTOMER,
        subscription: 'sub_new',
        auto_advance: false,
        metadata: { filone_conversion_id: 'cc_any', filone_invoice_role: 'first' },
        parent: { subscription_details: { subscription: 'sub_new' } },
        lines: { data: [], has_more: false },
      } as unknown as Stripe.Invoice;
      if (!env.invoices.some((invoice) => invoice.id === 'in_tagged')) env.invoices.push(tagged);
      return { data: [tagged], has_more: false };
    };
    const preview = await previewContractConversion(request(), env.deps);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.firstInvoice?.id).toBe('in_tagged');
  });

  it('does not treat a missing auto_advance as held', async () => {
    const missing = holdReadBack(
      { id: 'in_any', status: 'draft', currency: 'usd', amount_due: 1 } as Stripe.Invoice,
      [],
    );
    const held = holdReadBack(
      {
        id: 'in_any',
        status: 'draft',
        currency: 'usd',
        amount_due: 1,
        auto_advance: false,
      } as Stripe.Invoice,
      [],
    );
    expect(missing.autoAdvance).toBe(true);
    expect(held.autoAdvance).toBe(false);
  });

  it('includes the mismatch digest in the reject audit key', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    const pending = await storedConversion(env, preview.backendConversionId);
    const digest = pending.invoiceMismatch?.snapshotDigest;
    if (!digest) throw new Error('missing digest');
    const rejected = await releaseFirstInvoice(
      await reviewedRelease(env, preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
        reviewedDigest: digest,
      }),
      env.deps,
    );
    expect(rejected).toMatchObject({
      ok: true,
      action: 'reject',
      operationId: `reject-in_stub-${digest}`,
    });
  });

  it.each(['releaseOperationId', 'releasedBy', 'releasedAt'] as const)(
    'refuses an already released invoice when %s is missing',
    async (field) => {
      const env = world();
      const preview = await previewContractConversion(request(), env.deps);
      await applyContractConversion(applyOf(preview), env.deps);
      await releaseOf(preview.backendConversionId, env.deps);
      const stored = await storedConversion(env, preview.backendConversionId);
      const planted = {
        ...stored,
        pk: `ORG#${ORG}`,
        sk: `CONTRACT_CONVERSION#${preview.backendConversionId}`,
      };
      delete planted[field];
      await env.deps.dynamo.send(
        new PutItemCommand({
          TableName: env.deps.billingTableName,
          Item: marshall(planted, { removeUndefinedValues: true }),
        }),
      );
      await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
        code: 'release_not_ready',
      });
    },
  );

  it('returns the resolve this attempt finished before a stored result', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.failSaveOnce = true;
    const failed = await applyContractConversion(applyOf(preview), env.deps);
    expect(failed).toMatchObject({ ok: false, code: 'outcome_uncertain' });
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.resolveResult = {
      ok: true,
      action: 'resolve',
      state: 'superseded',
      attempt: stored.attempt,
      stripeSubscriptionId: null,
      residual: {
        billingMode: null,
        subscriptionStatus: null,
        subscriptionId: null,
        stripeCustomerId: null,
        liveStatus: null,
        liveBillingMode: null,
        blocksNewCreate: false,
        rowMatchesLiveSubscription: false,
        note: 'stale',
      },
    };
    await putConversion(env, stored);
    env.deps.now = new Date(NOW.getTime() + 3 * 60 * 1000);
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: 'sub_new',
        liveBillingMode: null,
        liveStatus: 'active',
      },
      env.deps,
    );
    expect(resolved).toMatchObject({ ok: true, action: 'resolve', state: 'abandoned' });
    expect(resolved.residual.note).not.toBe('stale');
  });

  it('does not pay or send when the release lease expires during the clear check', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const list = env.deps.stripe.invoices.list.bind(env.deps.stripe.invoices);
    let jumped = false;
    env.deps.stripe.invoices.list = async (params) => {
      const page = await list(params);
      if (!jumped) {
        jumped = true;
        env.deps.now = new Date(env.deps.now.getTime() + 3 * 60 * 1000);
      }
      return page;
    };
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'release_not_ready',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('checks the release claim before finalizing a zero invoice', async () => {
    const held = await holdCreditedCycle(50000, 0);
    const stored = await storedConversion(held.env, held.preview.backendConversionId);
    const list = held.env.deps.stripe.invoices.list.bind(held.env.deps.stripe.invoices);
    let jumped = false;
    held.env.deps.stripe.invoices.list = async (params) => {
      const page = await list(params);
      if (!jumped) {
        jumped = true;
        held.env.deps.now = new Date(held.env.deps.now.getTime() + 3 * 60 * 1000);
      }
      return page;
    };
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(held.env, held.preview.backendConversionId, {
          review: 'release',
          invoiceId: 'in_cycle_sub_new',
          reviewedAmountCents: '0',
          reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
        }),
        held.env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
    expect(held.env.calls.filter((call) => call.name === 'invoices.finalizeInvoice')).toStrictEqual(
      [],
    );
    expect(held.env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    expect(held.env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('refuses an unreadable page while adopting, copying tax, listing drafts, subscriptions, and meters', async () => {
    const adopt = world({ handBuilt: { items: { data: [licensed(), metered()] } } });
    const adoptPreview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      adopt.deps,
    );
    const items = adopt.deps.stripe.subscriptionItems.list.bind(
      adopt.deps.stripe.subscriptionItems,
    );
    adopt.deps.stripe.subscriptionItems.list = async (params) => {
      const expanded =
        (params as { expand?: string[] }).expand?.includes('data.price.tiers') === true;
      if (!expanded) return items(params);
      if ('starting_after' in (params as object)) return { data: [], has_more: false };
      const page = await items(params);
      return { data: page.data.slice(0, 1), has_more: true };
    };
    const adopted = await applyContractConversion(applyOf(adoptPreview), adopt.deps);
    expect(adopted).toMatchObject({ ok: false, code: 'adopt_shape_mismatch' });

    const taxed = world();
    taxed.deps.stripe.customers.listTaxIds = async (_id, params) => {
      if (params?.starting_after) return { data: [], has_more: false };
      return { data: [{ id: 'txi_1', type: 'eu_vat', value: 'DE123' }], has_more: true };
    };
    const taxApply = await applyContractConversion(
      applyOf(
        await previewContractConversion(
          request({ taxId: { type: 'eu_vat', value: 'DE123' } }),
          taxed.deps,
        ),
      ),
      taxed.deps,
    );
    expect(taxApply).toMatchObject({ ok: false, code: 'stripe_page_incomplete' });

    const drafts = world();
    const invoiceList = drafts.deps.stripe.invoices.list.bind(drafts.deps.stripe.invoices);
    drafts.deps.stripe.invoices.list = async (params) => {
      if (!isDraftQuery(params)) return invoiceList(params);
      const fromDraftsFor = (new Error().stack ?? '').includes('draftsFor');
      if (!fromDraftsFor) return invoiceList(params);
      const continued = (params as { starting_after?: string }).starting_after;
      const page = continued
        ? { data: [], has_more: false }
        : { data: [{ id: 'in_page', status: 'draft' as const }], has_more: true };
      return page as Awaited<ReturnType<typeof invoiceList>>;
    };
    const draftApply = await applyContractConversion(
      applyOf(await previewContractConversion(request(), drafts.deps)),
      drafts.deps,
    );
    expect(draftApply).toMatchObject({
      ok: false,
      code: 'invoice_mismatch',
      message: 'The subscription drafts could not be read.',
    });

    const subs = world();
    const subscriptionList = subs.deps.stripe.subscriptions.list.bind(
      subs.deps.stripe.subscriptions,
    );
    subs.deps.stripe.subscriptions.list = async (params) => {
      const continued = (params as { starting_after?: string }).starting_after;
      const page = continued
        ? { data: [], has_more: false }
        : { data: [{ id: 'sub_page' }], has_more: true };
      return page as Awaited<ReturnType<typeof subscriptionList>>;
    };
    const subPreview = await previewContractConversion(request(), subs.deps);
    await expect(applyContractConversion(applyOf(subPreview), subs.deps)).rejects.toMatchObject({
      code: 'stripe_page_incomplete',
      message: 'The customer subscriptions could not be read.',
    });

    const meters = world();
    meters.deps.stripe.billing.meters.list = async (params) => {
      if (params?.starting_after) return { data: [], has_more: false };
      return {
        data: [{ id: METER, event_name: METER_EVENT, status: 'active' }],
        has_more: true,
      };
    };
    await expect(previewContractConversion(request(), meters.deps)).rejects.toMatchObject({
      code: 'stripe_page_incomplete',
      message: 'The usage meter could not be read.',
    });
  });

  it('does not pass the anchor when the fresh clock reads exactly the anchor second', async () => {
    const anchor = new Date('2026-12-01T15:00:00.000Z');
    const readings: string[] = [];
    const env = world({
      now: anchor,
      clock: () => {
        const at = new Date(anchor);
        readings.push(at.toISOString());
        return at;
      },
    });
    const preview = await previewContractConversion(fullPeriodRequest(), env.deps);
    readings.length = 0;
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied.ok).toBe(true);
    expect(readings.length).toBeGreaterThanOrEqual(3);
    expect(new Set(readings)).toStrictEqual(new Set(['2026-12-01T15:00:00.000Z']));
    expect(env.calls.some((call) => call.name === 'subscriptions.create')).toBe(true);
  });
});

function changedLine(
  line: Stripe.InvoiceLineItem,
  kind: 'quantity' | 'price' | 'item',
): Stripe.InvoiceLineItem {
  if (kind === 'quantity') return { ...line, quantity: 4 };
  if (kind === 'price') {
    return {
      ...line,
      pricing: { price_details: { price: 'price_other' } },
    } as Stripe.InvoiceLineItem;
  }
  return {
    ...line,
    parent: {
      type: 'invoice_item_details',
      invoice_item_details: { invoice_item: 'ii_other', proration: false },
    },
  } as Stripe.InvoiceLineItem;
}

async function putConversion(env: World, record: Awaited<ReturnType<typeof storedConversion>>) {
  await env.deps.dynamo.send(
    new PutItemCommand({
      TableName: env.deps.billingTableName,
      Item: marshall(
        {
          ...record,
          pk: `ORG#${ORG}`,
          sk: `CONTRACT_CONVERSION#${record.conversionId}`,
        },
        { removeUndefinedValues: true },
      ),
    }),
  );
}

function manualFeeLine(input: {
  id: string;
  amount: number;
  start: number;
  end: number;
  price?: string;
}): Stripe.InvoiceLineItem {
  return {
    id: input.id,
    amount: input.amount,
    description: 'manual fee',
    period: { start: input.start, end: input.end },
    pricing: { price_details: { price: input.price ?? 'price_fee' } },
    parent: {
      type: 'invoice_item_details',
      invoice_item_details: { invoice_item: `ii_${input.id}` },
    },
  } as Stripe.InvoiceLineItem;
}

describe('round 21 disputed', () => {
  it('does not collect a reviewed release of a manual item that replaced the held cycle', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          amountCents: '50000',
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const cycle = cycleDraftForCreate(start, end, 49000);
    env.invoices.push(cycle);
    await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    const line = cycle.lines?.data[0];
    if (!line) throw new Error('missing cycle line');
    line.amount = 50000;
    line.parent = {
      type: 'invoice_item_details',
      invoice_item_details: { invoice_item: 'ii_manual' },
    } as Stripe.InvoiceLineItem['parent'];
    cycle.amount_due = 50000;
    cycle.total = 50000;
    const stale = await storedConversion(env, preview.backendConversionId);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'release',
          invoiceId: 'in_cycle_sub_new',
          reviewedAmountCents: stale.invoiceMismatch?.amountCents ?? '49000',
          reviewedDigest: stale.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'review_refreshed' });
    const stored = await storedConversion(env, preview.backendConversionId);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'release',
          invoiceId: 'in_cycle_sub_new',
          reviewedAmountCents: stored.invoiceMismatch?.amountCents ?? '50000',
          reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_needs_review' });
    expect(env.calls.filter((call) => call.name === 'invoices.finalizeInvoice')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('refuses a stub apply when a zero manual fee on the approved price ends at the anchor', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const start = anchor - 24 * 60 * 60;
    env.invoices.push({
      ...draftInvoice('in_hidden'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 0,
      total: 0,
      lines: {
        data: [manualFeeLine({ id: 'il_hidden', amount: 0, start, end: anchor })],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: false, code: 'invoice_already_exists' });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
  });

  it('freezes a secondary draft whose overlapping fee is a manual invoice item', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 120000), {
      ...draftInvoice('in_manual_overlap'),
      auto_advance: true,
      customer: CUSTOMER,
      subscription: 'sub_new',
      parent: { subscription_details: { subscription: 'sub_new' } },
      amount_due: 100,
      total: 100,
      lines: {
        data: [manualFeeLine({ id: 'il_overlap', amount: 100, start, end })],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    expect(env.invoices.find((invoice) => invoice.id === 'in_manual_overlap')?.auto_advance).toBe(
      false,
    );
  });

  it('refuses a stub draft when a credit hides a manual fee on the approved price', async () => {
    const env = world({ handBuilt: {} });
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const start = Math.floor(Date.parse(preview.firstInvoice.periodStart) / 1000);
    const end = Math.floor(Date.parse(preview.firstInvoice.periodEnd) / 1000);
    env.invoices.push({
      ...draftInvoice('in_offset'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      amount_due: 0,
      total: 0,
      lines: {
        data: [
          manualFeeLine({ id: 'il_offset_fee', amount: 100, start, end, price: 'price_base' }),
          { id: 'il_offset_credit', amount: -100, description: 'credit', period: { start, end } },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice);
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({
      ok: false,
      code: 'invoice_already_exists',
      message: 'The draft already has a fee or a credit.',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
  });

  it('confirms an unchanged stub whose lines continue on the next page', async () => {
    const env = world();
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      const data = [...(invoice.lines?.data ?? [])];
      if (id !== 'in_stub' || data.length < 2) return invoice;
      env.extraLines.set(id, data.slice(1) as Stripe.InvoiceLineItem[]);
      return {
        ...invoice,
        lines: { data: data.slice(0, 1), has_more: true },
      } as Stripe.Invoice;
    };
    const created = env.deps.stripe.invoiceItems.create.bind(env.deps.stripe.invoiceItems);
    env.deps.stripe.invoiceItems.create = async (params, options) => {
      const item = await created(params, options);
      const invoice = env.invoices.find((entry) => entry.id === 'in_stub');
      const lines = invoice?.lines?.data;
      if (invoice && lines && lines.length === 1) {
        lines.push({
          id: 'il_meter_page',
          amount: 0,
          description: 'usage',
          period: lines[0]?.period,
        } as Stripe.InvoiceLineItem);
      }
      return item;
    };
    const applied = await applyContractConversion(
      applyOf(await previewContractConversion(request(), env.deps)),
      env.deps,
    );
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_stub' } });
  });

  it('does not confirm a stub whose owner changes on the read back', async () => {
    const env = world();
    const retrieve = env.deps.stripe.invoices.retrieve.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.retrieve = async (id, params) => {
      const invoice = await retrieve(id, params);
      if (id !== 'in_stub' || !(new Error().stack ?? '').includes('confirmStubHold'))
        return invoice;
      return {
        ...invoice,
        metadata: { ...invoice.metadata, filone_conversion_id: 'cc_other' },
      };
    };
    const applied = await applyContractConversion(
      applyOf(await previewContractConversion(request(), env.deps)),
      env.deps,
    );
    expect(applied).toMatchObject({ ok: false, code: 'invoice_not_held' });
  });
});

describe('round 21 ledger', () => {
  it('adopts a tagged first draft instead of creating another invoice', async () => {
    const env = world({ handBuilt: {} });
    const anchor = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    const tagged = {
      ...draftInvoice('in_tagged_first'),
      customer: CUSTOMER,
      subscription: 'sub_handbuilt',
      amount_due: 0,
      total: 0,
      metadata: { filone_conversion_id: 'cc_any', filone_invoice_role: 'first' },
      parent: { subscription_details: { subscription: 'sub_handbuilt' } },
      lines: {
        data: [
          {
            id: 'il_usage',
            amount: 0,
            description: 'usage',
            period: { start: anchor - 24 * 60 * 60, end: anchor },
          },
        ],
        has_more: false,
      },
    } as unknown as Stripe.Invoice;
    const previousLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    let pushed = false;
    const list = env.deps.stripe.invoices.list.bind(env.deps.stripe.invoices);
    env.deps.stripe.invoices.list = async (params) => {
      if (
        !pushed &&
        isDraftQuery(params) &&
        (new Error().stack ?? '').includes('holdAdoptedDraft')
      ) {
        pushed = true;
        env.invoices.push(tagged);
      }
      return list(params);
    };
    const preview = await previewContractConversion(
      request({
        mode: 'adopt',
        terms: { ...request().terms, stripeSubscriptionId: 'sub_handbuilt' },
      }),
      env.deps,
    );
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    Error.stackTraceLimit = previousLimit;
    expect(env.calls.filter((call) => call.name === 'invoices.create')).toStrictEqual([]);
    expect(applied).toMatchObject({ ok: true, firstInvoice: { id: 'in_tagged_first' } });
  });

  it('does not release a hold whose description changed and whose amount did not', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    const line = stub?.lines?.data[0];
    if (!stub || !line) throw new Error('missing stub line');
    line.description = 'renamed fee';
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.invoiceMismatch).toMatchObject({ review: 'pending', reason: 'changed' });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_needs_review',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.pay')).toStrictEqual([]);
  });

  it('does not reject while a card payment is still uncertain', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          amountCents: '50000',
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 49000));
    await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    const stored = await storedConversion(env, preview.backendConversionId);
    if (stored.firstInvoice)
      stored.firstInvoice = { ...stored.firstInvoice, paymentStatus: 'uncertain' };
    stored.releaseOperationId = 'release-open';
    await putConversion(env, stored);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_cycle_sub_new',
          reviewedAmountCents: stored.invoiceMismatch?.amountCents ?? '49000',
          reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
  });

  it('rejects after the release lease expires when nothing was paid or sent', async () => {
    const env = world({ now: new Date('2026-12-01T14:00:00.000Z') });
    const preview = await previewContractConversion(
      request({
        terms: {
          ...request().terms,
          amountCents: '50000',
          contractStartDate: '2026-12-01',
          contractEndDate: '2027-12-01',
        },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const start = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    const end = Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000);
    env.invoices.push(cycleDraftForCreate(start, end, 49000));
    await holdContractInvoice(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        invoiceId: 'in_cycle_sub_new',
      },
      env.deps,
    );
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.releasingBy = 'approver-1';
    stored.releasingUntil = new Date(env.deps.now.getTime() - 1000).toISOString();
    await putConversion(env, stored);
    const rejected = await releaseFirstInvoice(
      await reviewedRelease(env, preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_cycle_sub_new',
        reviewedAmountCents: stored.invoiceMismatch?.amountCents ?? '49000',
        reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
      }),
      env.deps,
    );
    expect(rejected).toMatchObject({ ok: true, action: 'reject', invoiceId: 'in_cycle_sub_new' });
  });

  it('does not treat a send-event list that repeats an earlier cursor as unsent', async () => {
    const env = world();
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.emailSendState = 'prepared';
    stored.emailSendOperationId = 'send-cc_any-in_stub';
    stored.emailSendPreparedAt = new Date(NOW.getTime() - 25 * 60 * 60 * 1000).toISOString();
    await saveConversion(env, stored);
    const created = Math.floor((NOW.getTime() - 25 * 60 * 60 * 1000) / 1000);
    const event = (id: string) => ({
      id,
      type: 'invoice.sent',
      created,
      data: { object: { id: 'in_other' } },
    });
    env.eventPages = [
      { data: [event('evt_a')], has_more: true },
      { data: [event('evt_b')], has_more: true },
      { data: [event('evt_a')], has_more: false },
    ];
    await expect(
      reconcileEmailSend(
        {
          orgId: ORG,
          backendConversionId: preview.backendConversionId,
          actor: { id: 'approver-1' },
          disposition: 'retry',
          evidence: 'looked at events',
        },
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'invoice_send_unreconciled' });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('releases a reviewed draft that already had a due date after finalize', async () => {
    const env = world();
    env.setDueDateOnFinalize = true;
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.due_date = Math.floor(Date.parse('2027-01-21T00:00:00.000Z') / 1000);
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ id: 'il_wrong', description: 'wrong', amount: 1 }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    const pending = await storedConversion(env, preview.backendConversionId);
    let sent = false;
    env.deps.stripe.invoices.sendInvoice = async (id) => {
      env.calls.push({ name: 'invoices.sendInvoice', args: [id] });
      if (!sent) {
        sent = true;
        throw new Error('stripe unavailable');
      }
      return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
    };
    const review = {
      review: 'release' as const,
      invoiceId: 'in_stub',
      reviewedAmountCents: '1',
      reviewedDigest: pending.invoiceMismatch?.snapshotDigest,
    };
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, review),
        env.deps,
      ),
    ).rejects.toThrow('stripe unavailable');
    const released = await releaseFirstInvoice(
      await reviewedRelease(env, preview.backendConversionId, review),
      env.deps,
    );
    expect(released).toMatchObject({ ok: true, action: 'release', waitingForRelease: false });
  });

  it('returns the stored resolve when a concurrent winner has the same actor and time', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    env.deps.failAtStep = 'create_subscription';
    await applyContractConversion(applyOf(preview), env.deps);
    env.plantResolveWinner = {
      note: 'stored residual',
      actorId: 'approver-1',
      at: env.deps.now.toISOString(),
    };
    const { resolveContractConversion } = await import('./contract-conversion-resolve.ts');
    const resolved = await resolveContractConversion(
      {
        orgId: ORG,
        backendConversionId: preview.backendConversionId,
        actor: { id: 'approver-1' },
        disposition: 'abandon',
        liveSubscriptionId: null,
        liveBillingMode: null,
        liveStatus: null,
      },
      env.deps,
    );
    expect(resolved).toMatchObject({
      ok: true,
      action: 'resolve',
      state: 'abandoned',
      residual: { note: 'stored residual' },
    });
  });

  it('does not send after the window expires during the claim read', async () => {
    const env = world();
    const start = env.deps.now;
    env.deps.clock = () => env.deps.now;
    const send = env.deps.dynamo.send.bind(env.deps.dynamo);
    env.deps.dynamo.send = async (command) => {
      const result = await send(command);
      if ((new Error().stack ?? '').includes('assertOwnReleaseClaim')) {
        env.deps.now = new Date(start.getTime() + 60_000);
      }
      return result;
    };
    const preview = await previewContractConversion(
      request({
        billingEmail: 'ap@example.com',
        terms: { ...request().terms, collectionMethod: 'send_invoice', daysUntilDue: 30 },
      }),
      env.deps,
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.emailSendState = 'prepared';
    stored.emailSendOperationId = 'send-cc_any-in_stub';
    stored.emailSendPreparedAt = new Date(
      start.getTime() - 24 * 60 * 60 * 1000 + 30_000,
    ).toISOString();
    await saveConversion(env, stored);
    env.deps.now = start;
    await expect(releaseOf(preview.backendConversionId, env.deps)).rejects.toMatchObject({
      code: 'invoice_send_unreconciled',
    });
    expect(env.calls.filter((call) => call.name === 'invoices.sendInvoice')).toStrictEqual([]);
  });

  it('refuses an unreadable price page while applying', async () => {
    const env = world();
    let listed = false;
    env.deps.stripe.prices.list = async () => {
      env.calls.push({ name: 'prices.list', args: [] });
      if (!listed) {
        listed = true;
        return {
          data: [{ id: 'price_page' }],
          has_more: true,
        } as unknown as Awaited<ReturnType<typeof env.deps.stripe.prices.list>>;
      }
      return { data: [], has_more: false } as unknown as Awaited<
        ReturnType<typeof env.deps.stripe.prices.list>
      >;
    };
    const preview = await previewContractConversion(request(), env.deps);
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toMatchObject({
      code: 'stripe_page_incomplete',
      message: 'The price catalog could not be read.',
    });
  });

  it('does not treat an equal observation time with a different digest as the same read', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const before = await storedConversion(env, preview.backendConversionId);
    if (!before.firstInvoice || !before.holdSnapshot) throw new Error('missing hold');
    before.changedHoldObservation = {
      invoice: before.firstInvoice,
      holdSnapshot: {
        ...before.holdSnapshot,
        readAt: env.deps.now.toISOString(),
        snapshotDigest: 'digest-other',
      },
      version: before.version,
    };
    await putConversion(env, before);
    const line = env.invoices.find((invoice) => invoice.id === 'in_stub')?.lines?.data[0];
    if (!line) throw new Error('missing line');
    line.quantity = 9;
    await expect(
      holdContractInvoice(
        { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
        env.deps,
      ),
    ).rejects.toThrow('first_invoice_not_held');
    const stored = await storedConversion(env, preview.backendConversionId);
    expect(stored.changedHoldObservation?.holdSnapshot.snapshotDigest).toBe('digest-other');
  });

  it('does not invent a rejection when the stored proof is missing', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    await applyContractConversion(applyOf(preview), env.deps);
    const stub = env.invoices.find((invoice) => invoice.id === 'in_stub');
    if (!stub) throw new Error('missing stub');
    stub.amount_due = 1;
    stub.total = 1;
    stub.lines = {
      data: [{ id: 'il_wrong', description: 'wrong', amount: 1 }],
      has_more: false,
    } as unknown as Stripe.Invoice['lines'];
    await holdContractInvoice(
      { orgId: ORG, backendConversionId: preview.backendConversionId, invoiceId: 'in_stub' },
      env.deps,
    );
    const pending = await storedConversion(env, preview.backendConversionId);
    await releaseFirstInvoice(
      await reviewedRelease(env, preview.backendConversionId, {
        review: 'reject',
        invoiceId: 'in_stub',
        reviewedAmountCents: '1',
        reviewedDigest: pending.invoiceMismatch?.snapshotDigest,
      }),
      env.deps,
    );
    const stored = await storedConversion(env, preview.backendConversionId);
    stored.rejectedBy = undefined;
    await putConversion(env, stored);
    await expect(
      releaseFirstInvoice(
        await reviewedRelease(env, preview.backendConversionId, {
          review: 'reject',
          invoiceId: 'in_stub',
          reviewedAmountCents: '1',
          reviewedDigest: stored.invoiceMismatch?.snapshotDigest,
        }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'release_not_ready' });
  });
});
