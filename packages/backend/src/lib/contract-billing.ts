import { BillingMode, SubscriptionStatus } from '@filone/shared';
import type Stripe from 'stripe';
import { resolveOrgId } from './billing-org-lookup.ts';

/**
 * Metadata key on the Stripe subscription and customer. Not Stripe's
 * subscription setting `billing_mode` (flexible or classic).
 */
export const STRIPE_BILLING_MODE_METADATA_KEY = 'billing_mode';

/**
 * A manual billing row marked as a contract.
 *
 * The status stays `manual`. That is what the access guard, the grace
 * enforcer and the webhook status condition already treat as never locked
 * and never canceled. `billingMode` only selects this row for usage reporting
 * and for the contract card-setup flag.
 */
export function isContractBillingRow(
  record: { subscriptionStatus?: string; billingMode?: string } | undefined,
): boolean {
  return (
    record?.subscriptionStatus === SubscriptionStatus.Manual &&
    record.billingMode === BillingMode.Contract
  );
}

export function isStripeContractBillingMode(metadata: Stripe.Metadata | null | undefined): boolean {
  return metadata?.[STRIPE_BILLING_MODE_METADATA_KEY] === BillingMode.Contract;
}

/** An open Stripe billing period the usage report can average over. */
export interface OpenContractPeriod {
  periodStart: string;
}

/**
 * The subscription has no open period yet.
 *
 * TODO(sc-1808): a contract that starts in the future, before its first
 * period, is this case. The PRD leaves the schedule and billing anchor open.
 * Callers skip the report. They do not fall back to dates stored on the
 * billing row, which go stale because webhook writes skip a manual row.
 */
export interface ContractPeriodNotStarted {
  notStarted: true;
}

export type ContractPeriod = OpenContractPeriod | ContractPeriodNotStarted;

export function readContractPeriodStart(
  subscription: Stripe.Subscription,
  nowMs: number,
): ContractPeriod {
  const start = subscription.items.data.at(0)?.current_period_start;
  if (start === undefined || start <= 0 || start * 1000 > nowMs) {
    return { notStarted: true };
  }
  return { periodStart: new Date(start * 1000).toISOString() };
}

export interface ContractInvoiceClassification {
  contract: boolean;
  orgId?: string;
  customerId?: string;
  subscriptionId?: string;
}

/**
 * Whether an invoice is for a contract.
 *
 * The event's own metadata is enough when Stripe copied `billing_mode` onto
 * the invoice or its subscription snapshot. Otherwise the customer, then the
 * subscription, then the billing row are checked. A manual row marked
 * `contract` counts even when the Stripe objects were not tagged.
 */
export async function classifyContractInvoice(
  invoice: Stripe.Invoice,
  deps: {
    retrieveCustomer: (id: string) => Promise<Stripe.Customer | Stripe.DeletedCustomer>;
    retrieveSubscription: (id: string) => Promise<Stripe.Subscription>;
    readBillingRow: (
      orgId: string,
    ) => Promise<{ subscriptionStatus?: string; billingMode?: string } | undefined>;
  },
): Promise<ContractInvoiceClassification> {
  const customerId = invoiceCustomerId(invoice);
  const subscriptionId = invoiceSubscriptionId(invoice);
  const inlineOrgId = resolveOrgId(
    invoice.metadata,
    invoice.parent?.subscription_details?.metadata,
    expandedCustomerMetadata(invoice.customer),
  );

  if (invoiceCarriesContractBillingMode(invoice)) {
    return { contract: true, customerId, subscriptionId, orgId: inlineOrgId };
  }
  if (!customerId) return { contract: false, subscriptionId };

  const customer = await deps.retrieveCustomer(customerId);
  const customerMetadata = customerMetadataOf(customer);
  let subscriptionMetadata: Stripe.Metadata | null | undefined;
  if (subscriptionId) {
    const subscription = await deps.retrieveSubscription(subscriptionId);
    subscriptionMetadata = subscription.metadata;
  }
  const orgId =
    resolveOrgId(customerMetadata, subscriptionMetadata, invoice.metadata) ?? inlineOrgId;
  if (
    isStripeContractBillingMode(customerMetadata) ||
    isStripeContractBillingMode(subscriptionMetadata)
  ) {
    return { contract: true, customerId, subscriptionId, orgId };
  }
  if (!orgId) return { contract: false, customerId, subscriptionId };

  const row = await deps.readBillingRow(orgId);
  return { contract: isContractBillingRow(row), customerId, subscriptionId, orgId };
}

function invoiceCarriesContractBillingMode(invoice: Stripe.Invoice): boolean {
  if (isStripeContractBillingMode(invoice.metadata)) return true;
  const details = invoice.parent?.subscription_details;
  if (details && isStripeContractBillingMode(details.metadata)) return true;
  if (isStripeContractBillingMode(metadataOfSubscription(details?.subscription))) return true;
  if (isStripeContractBillingMode(expandedCustomerMetadata(invoice.customer))) return true;
  // Webhook endpoints on an API version from before `parent` put the
  // subscription on the invoice itself.
  const legacy = invoice as Stripe.Invoice & {
    subscription?: string | Stripe.Subscription | null;
  };
  return isStripeContractBillingMode(metadataOfSubscription(legacy.subscription));
}

function invoiceCustomerId(invoice: Stripe.Invoice): string | undefined {
  const customer = invoice.customer;
  if (!customer) return undefined;
  return typeof customer === 'string' ? customer : customer.id;
}

function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const fromParent = idOfSubscription(invoice.parent?.subscription_details?.subscription);
  if (fromParent) return fromParent;
  const legacy = invoice as Stripe.Invoice & {
    subscription?: string | Stripe.Subscription | null;
  };
  return idOfSubscription(legacy.subscription);
}

function idOfSubscription(
  subscription: string | Stripe.Subscription | null | undefined,
): string | undefined {
  if (!subscription) return undefined;
  return typeof subscription === 'string' ? subscription : subscription.id;
}

function metadataOfSubscription(
  subscription: string | Stripe.Subscription | null | undefined,
): Stripe.Metadata | null | undefined {
  if (!subscription || typeof subscription === 'string') return undefined;
  return subscription.metadata;
}

function expandedCustomerMetadata(
  customer: Stripe.Invoice['customer'],
): Stripe.Metadata | null | undefined {
  if (!customer || typeof customer === 'string') return undefined;
  return customerMetadataOf(customer);
}

function customerMetadataOf(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
): Stripe.Metadata | null | undefined {
  if ('deleted' in customer && customer.deleted) return undefined;
  return customer.metadata;
}
