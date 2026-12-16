// Reads the billing row, the deletion fence, and Stripe. It does not write.
//
// A stored subscription is checked with verifyContractSubscription, so the
// refusal codes stay the ones part 1 already returns. A row with no
// subscription still has to clear the same fence before a preview is stored.

import { GetItemCommand } from '@aws-sdk/client-dynamodb';
import type Stripe from 'stripe';

import type { ContractConversionDeps } from './contract-conversion-deps.ts';
import type { ContractSnapshot } from './contract-conversion-material.ts';
import {
  ContractSubscriptionRefusal,
  billingKey,
  contractSubscriptionRefusalMessage,
  isContractSubscriptionId,
  profileKey,
  verifyContractSubscription,
  type ContractOpenInvoice,
  type VerifiedContractSubscription,
} from './contract-conversion.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

export interface LoadedOrg {
  snapshot: ContractSnapshot;
  customer: Stripe.Customer;
  subscription?: Stripe.Subscription;
  userId?: string;
}

export async function loadOrg(orgId: string, deps: ContractConversionDeps): Promise<LoadedOrg> {
  const row = await readBillingRow(orgId, deps);
  await assertProfileOpen(orgId, deps);
  const customer = await readCustomer(row.stripeCustomerId, deps);
  // A contract row with a blank or padded id cannot be verified. The preview
  // turns that into the manual-repair refusal. Any other unreadable id is the
  // part 1 invalid-id refusal.
  if (!row.subscriptionId) return loaded(row, customer, undefined, []);
  if (!isContractSubscriptionId(row.subscriptionId)) {
    if (row.billingMode === 'contract') return loaded(row, customer, undefined, []);
    refuseConversion(
      ContractSubscriptionRefusal.InvalidSubscriptionId,
      contractSubscriptionRefusalMessage(ContractSubscriptionRefusal.InvalidSubscriptionId),
    );
  }
  const verified = await verifyOwned(orgId, row, deps);
  if (verified.kind === 'ended') return loaded(row, customer, verified.subscription, []);
  const subscription = await deps.stripe.subscriptions.retrieve(verified.verified.subscriptionId);
  return loaded(row, customer, subscription, verified.verified.openInvoices);
}

async function verifyOwned(
  orgId: string,
  row: BillingRow,
  deps: ContractConversionDeps,
): Promise<
  | { kind: 'live'; verified: VerifiedContractSubscription }
  | { kind: 'ended'; subscription: Stripe.Subscription }
> {
  const result = await verifyContractSubscription(
    {
      orgId,
      subscriptionId: row.subscriptionId ?? '',
      stripeCustomerId: row.stripeCustomerId,
      meterEventName: deps.meterEventName,
    },
    deps,
  );
  if (result.ok) return { kind: 'live', verified: result };
  if (result.reason === ContractSubscriptionRefusal.SubscriptionEnded && row.subscriptionId) {
    const subscription = await deps.stripe.subscriptions.retrieve(row.subscriptionId);
    const customerId = customerIdOf(subscription.customer);
    if (customerId !== row.stripeCustomerId) {
      refuseConversion(
        ContractSubscriptionRefusal.WrongCustomer,
        contractSubscriptionRefusalMessage(ContractSubscriptionRefusal.WrongCustomer),
      );
    }
    return { kind: 'ended', subscription };
  }
  refuseConversion(result.reason, contractSubscriptionRefusalMessage(result.reason));
}

function customerIdOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
  return undefined;
}

function loaded(
  row: BillingRow,
  customer: Stripe.Customer,
  subscription: Stripe.Subscription | undefined,
  invoices: ContractOpenInvoice[],
): LoadedOrg {
  const userId = customer.metadata?.userId;
  return {
    customer,
    subscription,
    ...(typeof userId === 'string' && userId ? { userId } : {}),
    snapshot: {
      storedStripeCustomerId: row.stripeCustomerId,
      subscriptionStatus: row.subscriptionStatus ?? null,
      seenSubscriptionId: row.subscriptionId ?? null,
      billingMode: row.billingMode ?? null,
      stripeStatus: subscription?.status ?? null,
      customerEmail: customer.email ?? null,
      automaticTaxEnabled: subscription?.automatic_tax?.enabled === true,
      defaultPaymentMethodId: defaultPaymentMethodId(customer),
      openInvoices: invoices.map((invoice) => ({
        id: invoice.id,
        amount: invoice.amount,
        currency: invoice.currency,
        status: invoice.status,
        dueDate: invoice.dueDate ?? null,
      })),
    },
  };
}

export function defaultPaymentMethodId(customer: Stripe.Customer): string | null {
  const method = customer.invoice_settings?.default_payment_method;
  const methodId = idOf(method);
  if (methodId) return methodId;
  return idOf(customer.default_source);
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
  return null;
}

interface BillingRow {
  stripeCustomerId: string;
  subscriptionStatus?: string;
  subscriptionId?: string;
  billingMode?: string;
}

async function readBillingRow(orgId: string, deps: ContractConversionDeps): Promise<BillingRow> {
  const response = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.billingTableName,
      Key: billingKey(orgId),
      ConsistentRead: true,
    }),
  );
  const item = response.Item;
  if (!item)
    refuseConversion(ContractSubscriptionRefusal.MissingBillingRow, 'The org has no billing row.');
  if (Object.hasOwn(item, 'deletedAt')) {
    refuseConversion(ContractSubscriptionRefusal.OrgDeleting, 'The org is being deleted.');
  }
  const customerId = item.stripeCustomerId?.S;
  if (!customerId) {
    refuseConversion(
      ContractSubscriptionRefusal.MissingStripeCustomer,
      'The billing row has no Stripe customer.',
    );
  }
  return {
    stripeCustomerId: customerId,
    ...(item.subscriptionStatus?.S !== undefined
      ? { subscriptionStatus: item.subscriptionStatus.S }
      : {}),
    ...(item.subscriptionId?.S !== undefined ? { subscriptionId: item.subscriptionId.S } : {}),
    ...(item.billingMode?.S !== undefined ? { billingMode: item.billingMode.S } : {}),
  };
}

async function assertProfileOpen(orgId: string, deps: ContractConversionDeps): Promise<void> {
  const response = await deps.dynamo.send(
    new GetItemCommand({
      TableName: deps.userInfoTableName,
      Key: profileKey(orgId),
      ConsistentRead: true,
    }),
  );
  const item = response.Item;
  if (!item || Object.hasOwn(item, 'deleting')) {
    refuseConversion(ContractSubscriptionRefusal.OrgDeleting, 'The org is being deleted.');
  }
}

async function readCustomer(
  customerId: string,
  deps: ContractConversionDeps,
): Promise<Stripe.Customer> {
  try {
    const customer = await deps.stripe.customers.retrieve(customerId);
    if (customer.deleted) {
      refuseConversion(
        ContractSubscriptionRefusal.CustomerDeleted,
        'The Stripe customer is deleted.',
      );
    }
    return customer;
  } catch (error) {
    if (deps.isResourceMissing(error)) {
      refuseConversion(
        ContractSubscriptionRefusal.CustomerMissing,
        'The Stripe customer does not exist.',
      );
    }
    throw error;
  }
}
