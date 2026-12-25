import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PlanId, SubscriptionStatus } from '@filone/shared';

import { PaymentMethodCard } from './PaymentMethodCard';

function renderWithoutCard(status: SubscriptionStatus) {
  render(
    <PaymentMethodCard
      billing={{ subscription: { planId: PlanId.PayAsYouGo, status } }}
      mayManage
      onManage={vi.fn()}
      onAddCard={vi.fn()}
    />,
  );
}

describe('PaymentMethodCard with no card on file', () => {
  it('says a trial needs a card before it ends', () => {
    renderWithoutCard(SubscriptionStatus.Trialing);

    expect(screen.getByText('Needed before your trial ends')).toBeInTheDocument();
  });

  it.each([SubscriptionStatus.Inactive, SubscriptionStatus.Canceled])(
    'does not mention a trial when the plan is %s',
    (status) => {
      renderWithoutCard(status);

      expect(screen.getByText('Needed for pay as you go')).toBeInTheDocument();
      expect(screen.queryByText(/trial/)).not.toBeInTheDocument();
    },
  );
});
