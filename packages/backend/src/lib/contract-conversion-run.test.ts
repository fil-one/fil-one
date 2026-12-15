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
  statusContractConversion,
} from './contract-conversion-apply.ts';
import type { ContractConversionDeps, ConversionStripe } from './contract-conversion-deps.ts';
import { previewContractConversion } from './contract-conversion-preview.ts';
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
  priceList: { id: string; active?: boolean; lookup_key?: string | null }[];
  failSaveOnce: boolean;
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
  selfServePriceId?: string;
  now?: Date;
  handBuilt?: Record<string, unknown>;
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
    ...(options?.status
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
    if (input.Item) items.set(itemKey(input.Item.pk?.S, input.Item.sk?.S), input.Item);
    return {};
  });
  ddb.on(UpdateItemCommand).callsFake((input) => {
    const key = itemKey(input.Key?.pk?.S, input.Key?.sk?.S);
    const values = unmarshall(input.ExpressionAttributeValues ?? {});
    const current = items.get(key);
    const plain = current ? unmarshall(current) : { pk: input.Key?.pk?.S, sk: input.Key?.sk?.S };
    if (input.UpdateExpression?.includes('applyExpiresAt') && !canClaim(plain, values)) {
      throw new ConditionalCheckFailedException({ message: 'conditional', $metadata: {} });
    }
    const next = input.UpdateExpression?.includes('applyExpiresAt')
      ? {
          ...plain,
          state: 'applying',
          attempt: values[':attempt'],
          approverId: values[':approver'],
          updatedAt: values[':now'],
          applyExpiresAt: values[':expires'],
        }
      : { ...plain, conversionId: values[':none'] };
    items.set(key, marshall(next, { removeUndefinedValues: true }));
    return {};
  });
  ddb
    .on(TransactWriteItemsCommand)
    .callsFake((input) => applyTransaction(items, input.TransactItems ?? []));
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

function applyTransaction(
  items: Map<string, Record<string, AttributeValue>>,
  transact: {
    ConditionCheck?: { Key?: Record<string, AttributeValue> };
    Update?: {
      Key?: Record<string, AttributeValue>;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    };
  }[],
): Record<string, never> {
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
  row.updatedAt = values[':now']?.S;
  delete row.gracePeriodEndsAt;
  delete row.canceledAt;
  delete row.lastPaymentFailedAt;
  items.set(key, marshall(row, { removeUndefinedValues: true }));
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
      retrieve: async (id) => subscriptions.get(id) ?? missing(id),
      list: async () => ({ data: [...subscriptions.values()], has_more: false }),
      create: async (params) => {
        note('subscriptions.create', [params]);
        const created = subscription('sub_new', {
          metadata: params.metadata as Stripe.Metadata,
          collection_method: params.collection_method as Stripe.Subscription.CollectionMethod,
          days_until_due: params.days_until_due as number | null,
          cancel_at: (params.cancel_at as number | undefined) ?? null,
          automatic_tax: params.automatic_tax as Stripe.Subscription.AutomaticTax,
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
      list: async () => ({ data: [licensed(), metered()], has_more: false }),
    },
    invoices: {
      list: async (params) => ({
        data: state().invoices.filter(
          (invoice) => invoice.status === (params as { status?: string }).status,
        ),
        has_more: false,
      }),
      retrieve: async (id) =>
        state().invoices.find((invoice) => invoice.id === id) ?? draftInvoice(id),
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
        return draftInvoice(id);
      },
      finalizeInvoice: async (id) => {
        note('invoices.finalizeInvoice', [id]);
        const found = state().invoices.find((invoice) => invoice.id === id);
        if (found) found.status = 'open';
        return { ...(found ?? draftInvoice(id)), status: 'open' } as Stripe.Invoice;
      },
      sendInvoice: async (id) => {
        note('invoices.sendInvoice', [id]);
        return { ...draftInvoice(id), status: 'open' } as Stripe.Invoice;
      },
      pay: async (id) => {
        note('invoices.pay', [id]);
        return { ...draftInvoice(id), status: 'paid' } as Stripe.Invoice;
      },
    },
    invoiceItems: {
      create: async (params, options) => {
        note('invoiceItems.create', [params, options]);
        return {};
      },
    },
    prices: {
      list: async (params) => ({
        data:
          state().priceList.length > 0
            ? state().priceList.filter((price) =>
                params.lookup_keys.includes(price.lookup_key ?? ''),
              )
            : params.lookup_keys.map(synthesizePrice),
        has_more: false,
      }),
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
      { up_to: Number(cap), unit_amount: 0 },
      { up_to: null, unit_amount_decimal: rate === '12000' ? '12' : '1' },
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
    items: { data: [licensed(), metered()] },
    ...overrides,
  } as Stripe.Subscription;
}

function draftInvoice(id: string): Stripe.Invoice {
  return {
    id,
    status: 'draft',
    amount_due: 65806,
    currency: 'usd',
    due_date: null,
    lines: { data: [] },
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
      contractEndDate: '2027-12-15',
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
    expect(env.calls.map((call) => call.name)).toStrictEqual([]);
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
    expect(env.calls).toStrictEqual([]);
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
    env.customer.invoice_settings.default_payment_method = 'pm_old';
    const applied = await applyContractConversion(applyOf(preview), env.deps);
    expect(applied).toMatchObject({ ok: true });
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({ default_payment_method: 'pm_saved' });
    const cancelAt = env.calls.findIndex((call) => call.name === 'subscriptions.cancel');
    const defaultAt = env.calls.findIndex(
      (call) =>
        call.name === 'customers.update' &&
        JSON.stringify(call.args[1]).includes('default_payment_method'),
    );
    expect(cancelAt).toBeGreaterThan(-1);
    expect(defaultAt).toBeGreaterThan(cancelAt);
  });

  it('refuses apply when a card appears that this conversion did not save', async () => {
    const env = world({ card: null });
    const preview = await previewContractConversion(request(), env.deps);
    env.customer.invoice_settings.default_payment_method = 'pm_other';
    await expect(applyContractConversion(applyOf(preview), env.deps)).rejects.toThrow(
      expect.objectContaining({ code: 'card_required' }),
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
    expect(closed).toStrictEqual({ ok: true, action: 'close', state: 'closed' });
  });
});

describe('fixture, adopt, and the remaining decisions', () => {
  it('matches the shared preview, apply, and status fixture', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./contract-conversion-fixture.json', import.meta.url), 'utf8'),
    );
    const env = world();
    const preview = await previewContractConversion(fixture.preview.request, env.deps);
    expect(preview).toStrictEqual(fixture.preview.response);
    const applied = await applyContractConversion(fixture.apply.request, env.deps);
    expect(applied).toStrictEqual(fixture.apply.response);
    const status = await statusContractConversion(fixture.status.request, env.deps);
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
      args: [OLD, { collection_method: 'send_invoice', days_until_due: 30 }],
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

  it('holds the full first period as a draft and anchors Stripe on the next invoice', async () => {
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
    expect(preview).toMatchObject({ stubDays: 0, stubFeeCents: '0' });
    await applyContractConversion(applyOf(preview), env.deps);
    const created = env.calls.find((call) => call.name === 'subscriptions.create');
    expect(created?.args[0]).toMatchObject({
      billing_cycle_anchor: Math.floor(Date.parse('2027-01-01T15:00:00.000Z') / 1000),
      proration_behavior: 'none',
    });
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoiceItems.create',
        args: expect.arrayContaining([expect.objectContaining({ amount: 120000 })]),
      }),
    );
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.create',
        args: expect.arrayContaining([expect.objectContaining({ auto_advance: false })]),
      }),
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
    expect(env.calls).toContainEqual({ name: 'invoices.finalizeInvoice', args: ['in_stub'] });
  });
});

describe('round 1 refusals', () => {
  it('refuses a mid-month overage contract because the stub cap cannot be priced', async () => {
    const env = world();
    await expect(
      previewContractConversion(
        request({ terms: { ...request().terms, overageEnabled: true } }),
        env.deps,
      ),
    ).rejects.toMatchObject({ code: 'stub_included_unenforceable' });
    expect(env.calls.filter((call) => call.name === 'prices.create')).toStrictEqual([]);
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

  it('records who released a paid card invoice and turns auto-advance on', async () => {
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
    expect(released.waitingForRelease).toBe(false);
    expect(env.calls).toContainEqual(
      expect.objectContaining({
        name: 'invoices.update',
        args: ['in_stub', { auto_advance: true }],
      }),
    );
    expect(env.calls).toContainEqual({ name: 'invoices.pay', args: ['in_stub'] });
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
        Key: marshall({ pk: `ORG#${ORG}`, sk: 'CONTRACT_AUDIT#cc_any#release' }),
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
    expect(released.waitingForRelease).toBe(false);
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
    await expect(
      holdContractInvoice({ ...actor, invoiceId: 'in_other_customer' }, env.deps),
    ).rejects.toMatchObject({ code: 'wrong_customer' });
    env.invoices.push({
      ...draftInvoice('in_open_new'),
      status: 'open',
      customer: CUSTOMER,
      subscription: 'sub_new',
    } as Stripe.Invoice);
    await expect(
      holdContractInvoice({ ...actor, invoiceId: 'in_open_new' }, env.deps),
    ).rejects.toMatchObject({ code: 'invoice_not_draft' });
    env.invoices.push({
      ...draftInvoice('in_other_conversion'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      metadata: { filone_conversion_id: 'cc_other' },
    } as Stripe.Invoice);
    await expect(
      holdContractInvoice({ ...actor, invoiceId: 'in_other_conversion' }, env.deps),
    ).rejects.toMatchObject({ code: 'invoice_not_held' });
    env.invoices.push({
      ...draftInvoice('in_later'),
      customer: CUSTOMER,
      subscription: 'sub_new',
      metadata: { filone_conversion_id: 'cc_any' },
    } as Stripe.Invoice);
    const later = await holdContractInvoice({ ...actor, invoiceId: 'in_later' }, env.deps);
    expect(later).toMatchObject({ ok: true, held: true, invoiceId: 'in_later' });
    const status = await statusContractConversion(actor, env.deps);
    expect(status.firstInvoice?.id).toBe('in_stub');
    await markInvoiceReleased(env, preview.backendConversionId);
    await expect(
      holdContractInvoice({ ...actor, invoiceId: 'in_stub' }, env.deps),
    ).rejects.toMatchObject({ code: 'invoice_already_released' });
  });

  it('conditions preview, lease, and record writes, and writes the audit before the row changes', async () => {
    const env = world();
    const preview = await previewContractConversion(request(), env.deps);
    const previewPuts = ddb.commandCalls(PutItemCommand).map((call) => call.args[0].input);
    expect(previewPuts.map((input) => input.ConditionExpression)).toEqual(
      expect.arrayContaining([
        'attribute_not_exists(sk) OR (#state = :previewed AND version = :prior)',
        'attribute_not_exists(pk) OR conversionId = :id OR conversionId = :none OR attribute_not_exists(conversionId)',
      ]),
    );
    await applyContractConversion(applyOf(preview), env.deps);
    const puts = ddb.commandCalls(PutItemCommand).map((call) => call.args[0].input);
    const intent = puts.find((input) => input.Item?.sk?.S === 'CONTRACT_AUDIT#cc_any#intent');
    expect(intent?.ConditionExpression).toBe('attribute_not_exists(sk)');
    const ordered = ddb.calls();
    const intentAt = ordered.findIndex(
      (call) => commandInput(call).Item?.sk?.S === 'CONTRACT_AUDIT#cc_any#intent',
    );
    const manualAt = ordered.findIndex((call) => {
      const update = commandInput(call).TransactItems?.[1]?.Update;
      return update?.ExpressionAttributeValues?.[':to']?.S === SubscriptionStatus.Manual;
    });
    expect(intentAt).toBeGreaterThan(-1);
    expect(manualAt).toBeGreaterThan(intentAt);
    expect(puts.some((input) => input.ConditionExpression === 'version = :seen')).toBe(true);
    const claim = ddb
      .commandCalls(UpdateItemCommand)
      .map((call) => call.args[0].input)
      .find((input) => input.UpdateExpression?.includes('applyExpiresAt'));
    expect(claim?.ConditionExpression).toContain('#state = :previewed');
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

interface SentCommand {
  Item?: { sk?: { S?: string } };
  TransactItems?: {
    Update?: { ExpressionAttributeValues?: Record<string, { S?: string }> };
  }[];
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
  env.customer.invoice_settings.default_payment_method = paymentMethodId;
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
