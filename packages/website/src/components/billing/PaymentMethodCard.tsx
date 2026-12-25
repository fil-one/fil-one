import { ArrowSquareOutIcon, CreditCardIcon, ReceiptIcon } from '@phosphor-icons/react/dist/ssr';
import { SubscriptionStatus, type BillingInfo } from '@filone/shared';

import { Button } from '../Button';
import { Card } from '../Card';
import { IconBox } from '../IconBox';
import { CardBrandMark } from './CardBrandMark';
import {
  allowsPaymentMethodChange,
  getCardBrandName,
  paymentPosture,
} from '../../lib/billing-view.js';
import type { PaymentPosture } from '../../lib/billing-view.js';

export type PaymentMethodCardProps = {
  billing: BillingInfo;
  mayManage: boolean;
  /** Opens the Stripe portal, where a card on file is changed. */
  onManage: () => void;
  /** Starts the flow that puts a first card on file. */
  onAddCard: () => void;
};

/**
 * How this organization pays.
 *
 * Label, value, detail — the same three lines as the plan card beside it, so the
 * pair reads as a pair and their two actions sit on one line. The tile indents
 * the value and its expiry, which is the trade for having a glyph at all: the
 * label row is what keeps the two cards aligned with each other.
 *
 * The two buttons that open Stripe's portal carry the trailing arrow Manage
 * plan uses, because they go to the same place. Add card does not: it opens a
 * dialog here.
 *
 * Three states rather than two. A billed account with no card on file is
 * invoiced, not missing something: contracted customers are billed by invoice,
 * and "No payment method added" over an active Business plan reads as a fault
 * in the account. An account with no paid plan running does need one, and the
 * line under it says why: a trial is ending, or pay as you go takes a card.
 */
export function PaymentMethodCard({
  billing,
  mayManage,
  onManage,
  onAddCard,
}: PaymentMethodCardProps) {
  const posture = paymentPosture(billing);
  const card = billing.paymentMethod;
  const canChangePayment = allowsPaymentMethodChange(billing.subscription);
  // A contract with no card is still invoiced. The action is adding a card,
  // not the portal's Manage, which can cancel a send_invoice subscription.
  const actionPosture =
    canChangePayment && billing.subscription.billingMode === 'contract' && posture === 'invoiced'
      ? 'needs-card'
      : posture;

  return (
    // A column the full height of the grid cell, so the details below the label
    // can be centred in whatever height the plan card beside it sets.
    <Card className="flex flex-col">
      <div className="flex flex-1 flex-col gap-1">
        {/* The action rides the label row, which is what puts it level with the
            plan card's button beside it. */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h3 className="text-sm font-medium text-zinc-900">Payment method</h3>
          {/* An unmarked manual org has nothing in Stripe to manage. A contract
              may add or update a card while that flag is on. */}
          {mayManage && canChangePayment && (
            <PaymentAction posture={actionPosture} onManage={onManage} onAddCard={onAddCard} />
          )}
        </div>

        {/* The label stays level with the plan card's; the details centre in
            the space under it. When the plan card runs taller, for a discount,
            the difference splits above and below the card instead of
            collecting as an empty band at the bottom. */}
        <div className="flex flex-1 flex-col justify-center pt-1">
          {posture === 'card' && card && (
            <div className="flex items-center gap-3">
              {/* The network's own mark, in its colour, rather than a generic
                  card glyph: it says which card at a glance. */}
              <CardBrandMark brand={card.brand} />
              <div className="min-w-0">
                {/* The brand and the last four, which is how a card is named
                  everywhere else it appears. Four dots, not twelve: the digits
                  nobody has are not information. */}
                <p className="text-sm whitespace-nowrap text-zinc-900">
                  {getCardBrandName(card.brand)}
                  {' •••• '}
                  <span className="tabular-nums">{card.last4}</span>
                </p>
                <p className="text-xs text-zinc-500 tabular-nums">
                  Expires {String(card.expMonth).padStart(2, '0')}/{String(card.expYear).slice(-2)}
                </p>
              </div>
            </div>
          )}

          {posture === 'invoiced' && (
            <div className="flex items-center gap-3" data-testid="billed-by-invoice">
              <IconBox icon={ReceiptIcon} color="grey" size="md" />
              <p className="text-sm text-zinc-900">Payments via invoice</p>
            </div>
          )}

          {posture === 'needs-card' && (
            <div className="flex items-center gap-3">
              <IconBox icon={CreditCardIcon} color="grey" size="md" />
              <div className="min-w-0">
                <p className="text-sm text-zinc-900">No card on file</p>
                <p className="text-xs text-zinc-500">
                  {billing.subscription.status === SubscriptionStatus.Trialing
                    ? 'Needed before your trial ends'
                    : 'Needed for pay as you go'}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

/** Whichever single action this posture leads to, if any. */
function PaymentAction({
  posture,
  onManage,
  onAddCard,
}: {
  posture: PaymentPosture;
  onManage: () => void;
  onAddCard: () => void;
}) {
  // A first card goes on file through a dialog here, so that one keeps its own
  // glyph and no arrow. The other two open Stripe's portal.
  if (posture === 'needs-card') {
    return (
      <Button
        id="billing-add-payment-button"
        variant="tertiary"
        size="sm"
        // The same pull as the plan card's action: a control must not set the
        // height of the label row, or the title sits lower than the card's
        // padding everywhere else.
        className="-my-1.5"
        icon={CreditCardIcon}
        onClick={onAddCard}
      >
        Add card
      </Button>
    );
  }

  return (
    <Button
      id={posture === 'card' ? 'billing-update-payment-button' : 'billing-invoiced-manage-button'}
      variant="tertiary"
      size="sm"
      className="-my-1.5"
      icon={ArrowSquareOutIcon}
      iconPosition="right"
      onClick={onManage}
    >
      {posture === 'card' ? 'Update' : 'Manage'}
    </Button>
  );
}
