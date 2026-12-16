import { postSlackDm, resolveSlackDm } from './slack-dm.ts';

/**
 * A contract billing problem a person has to see.
 *
 * While this is in testing the message is a Slack DM to `SLACK_ALERTS_DM_USER_ID`,
 * sent with `chat.postMessage` and `SLACK_BOT_TOKEN`. Either variable missing,
 * empty, or still the deploy placeholder `unset` keeps the log line and skips
 * the post. The account is never locked, canceled, or deleted from here.
 */
export const ContractBillingAlertKind = {
  SubscriptionCanceled: 'subscription_canceled',
  PaymentFailed: 'payment_failed',
  InvoiceOverdue: 'invoice_overdue',
  /** Stripe reports the contract subscription past_due or unpaid. */
  SubscriptionPastDue: 'subscription_past_due',
  /** The grace enforcer refused to cancel a contract subscription. */
  CancelSkipped: 'cancel_skipped',
  /** An active contract is set to end, before Stripe deletes it. */
  CancelScheduled: 'cancel_scheduled',
  /** The Stripe customer was deleted. The subscription was not. */
  CustomerDeleted: 'customer_deleted',
  /** The daily usage run skipped a contract row instead of metering it. */
  UsageSkipped: 'usage_skipped',
  /**
   * A tagged subscription became active while the past_due row still names
   * another subscription. The row is not repointed.
   */
  ReplacementSubscription: 'replacement_subscription',
  /** A card-setup Checkout completion was ignored instead of saving a card. */
  CardSetupIgnored: 'card_setup_ignored',
  /** A held first invoice does not match the approved preview. */
  FirstInvoiceMismatch: 'first_invoice_mismatch',
  /** The hold invoke failed and the invoice could not be identified. */
  HoldInvokeFailed: 'hold_invoke_failed',
} as const;
export type ContractBillingAlertKind =
  (typeof ContractBillingAlertKind)[keyof typeof ContractBillingAlertKind];

export interface ContractBillingAlert {
  kind: ContractBillingAlertKind;
  /** The Stripe event, or the job, that raised it. */
  eventType: string;
  orgId?: string;
  customerId?: string;
  subscriptionId?: string;
  invoiceId?: string;
  /** Stripe's subscription status, when the alert is about past_due or unpaid. */
  stripeStatus?: string;
  /** Why a usage run skipped the row. A fixed code, never a secret or a payload. */
  reason?: string;
  /**
   * The subscription id already stored on the billing row, when the event is
   * about a different subscription and the row must not be repointed.
   */
  storedSubscriptionId?: string;
}

/**
 * Tell someone a contract needs a person.
 *
 * The log line is always written. The Slack DM is sent only when both
 * `SLACK_BOT_TOKEN` and `SLACK_ALERTS_DM_USER_ID` are set. A rejected post is
 * logged and swallowed: the caller has already decided not to lock or delete,
 * and a throw would retry that decision.
 */
export async function alertContractBillingIssue(alert: ContractBillingAlert): Promise<void> {
  console.warn('[contract-billing] alert', alert);
  const dm = resolveSlackDm(process.env);
  if (!dm.ok) {
    if (!dm.unset) console.warn('[contract-billing] slack dm skipped', dm.reason);
    return;
  }
  try {
    await postSlackDm(dm.token, dm.userId, formatContractBillingAlert(alert));
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Slack DM was not accepted.';
    console.error('[contract-billing] slack dm failed', reason);
  }
}

/** Plain text for the DM. Ids only: the token never reaches this string. */
export function formatContractBillingAlert(alert: ContractBillingAlert): string {
  const lines = ['Contract billing alert', `Kind: ${alert.kind}`, `Event: ${alert.eventType}`];
  if (alert.stripeStatus) lines.push(`Stripe status: ${alert.stripeStatus}`);
  if (alert.reason) lines.push(`Reason: ${alert.reason}`);
  if (alert.orgId) lines.push(`Org: ${alert.orgId}`);
  if (alert.customerId) lines.push(`Customer: ${alert.customerId}`);
  if (alert.subscriptionId) lines.push(`Subscription: ${alert.subscriptionId}`);
  if (alert.storedSubscriptionId) lines.push(`Row subscription: ${alert.storedSubscriptionId}`);
  if (alert.invoiceId) lines.push(`Invoice: ${alert.invoiceId}`);
  return lines.join('\n');
}
