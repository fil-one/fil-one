import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PlanId, SubscriptionStatus } from '@filone/shared';

import { UsageCard } from './UsageCard.js';

describe('UsageCard', () => {
  it('keeps the trial heading when the storage cap is 0', () => {
    render(
      <UsageCard
        subscription={{
          planId: PlanId.FreeTrial,
          status: SubscriptionStatus.Trialing,
          trialStorageLimitBytes: 0,
          trialEgressLimitBytes: 2_000_000_000_000,
        }}
        storageBytesUsed={0}
        egressBytesUsed={0}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Usage during your trial' })).toBeInTheDocument();
    expect(screen.queryByText(/Free/)).not.toBeInTheDocument();
  });
});
