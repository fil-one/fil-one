/**
 * A contract billing problem a person has to see.
 *
 * The destination is not decided. The billing-modes PRD recommends a message
 * to the account owner and support, a DM while the flow is being tested, and
 * an owner, acknowledgement time and escalation on each alert. Until that
 * channel exists, {@link alertContractBillingIssue} is the only destination.
 */
export const ContractBillingAlertKind = {
  SubscriptionCanceled: 'subscription_canceled',
  PaymentFailed: 'payment_failed',
  InvoiceOverdue: 'invoice_overdue',
} as const;
export type ContractBillingAlertKind =
  (typeof ContractBillingAlertKind)[keyof typeof ContractBillingAlertKind];

export interface ContractBillingAlert {
  kind: ContractBillingAlertKind;
  /** The Stripe event that raised it. */
  eventType: string;
  orgId?: string;
  customerId?: string;
  subscriptionId?: string;
  invoiceId?: string;
}

/**
 * Tell someone a contract subscription was canceled, its payment failed, or
 * its invoice is overdue.
 *
 * TODO(sc-1808): send this once the channel is chosen. This logs and returns.
 * It must not lock the account, cancel it, or change the billing row.
 */
export function alertContractBillingIssue(alert: ContractBillingAlert): void {
  console.warn('[contract-billing] alert', alert);
}
