import { describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import { BillingMode, SubscriptionStatus } from '@filone/shared';

import {
  classifyContractInvoice,
  isContractBillingRow,
  isStripeContractBillingMode,
  readContractPeriodStart,
} from './contract-billing.ts';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const OPEN_PERIOD_START = Math.floor(Date.parse('2026-05-01T00:00:00.000Z') / 1000);

function subscriptionWithPeriod(start: number | undefined): Stripe.Subscription {
  return {
    items: { data: start === undefined ? [] : [{ current_period_start: start }] },
  } as unknown as Stripe.Subscription;
}

describe('isContractBillingRow', () => {
  it('is a contract when a manual row is marked contract', () => {
    expect(
      isContractBillingRow({
        subscriptionStatus: SubscriptionStatus.Manual,
        billingMode: BillingMode.Contract,
      }),
    ).toBe(true);
  });

  it('is not a contract for a manual row with no mark', () => {
    expect(isContractBillingRow({ subscriptionStatus: SubscriptionStatus.Manual })).toBe(false);
  });

  it('is not a contract for a self-serve row', () => {
    expect(
      isContractBillingRow({
        subscriptionStatus: SubscriptionStatus.Active,
        billingMode: BillingMode.Contract,
      }),
    ).toBe(false);
  });
});

describe('isStripeContractBillingMode', () => {
  it('reads billing_mode=contract off Stripe metadata', () => {
    expect(isStripeContractBillingMode({ billing_mode: 'contract' })).toBe(true);
  });

  it('does not treat any other metadata value as a contract', () => {
    expect(isStripeContractBillingMode({ billing_mode: 'flexible' })).toBe(false);
    expect(isStripeContractBillingMode(undefined)).toBe(false);
  });
});

describe('readContractPeriodStart', () => {
  it('returns the subscription item period as an ISO time', () => {
    expect(readContractPeriodStart(subscriptionWithPeriod(OPEN_PERIOD_START), NOW)).toStrictEqual({
      periodStart: '2026-05-01T00:00:00.000Z',
    });
  });

  it.each([
    ['missing', undefined],
    ['not positive', 0],
    ['still in the future', Math.floor(NOW / 1000) + 86_400],
  ] as const)('has not started when the period is %s', (_case, start) => {
    expect(readContractPeriodStart(subscriptionWithPeriod(start), NOW)).toStrictEqual({
      notStarted: true,
    });
  });
});

describe('classifyContractInvoice', () => {
  const retrieveCustomer = vi.fn();
  const retrieveSubscription = vi.fn();
  const readBillingRow = vi.fn();

  it('reads the contract mark on the invoice subscription snapshot and does not retrieve', async () => {
    retrieveCustomer.mockClear();
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      metadata: { orgId: 'any-org' },
      parent: {
        subscription_details: {
          metadata: { billing_mode: 'contract', orgId: 'any-org' },
          subscription: 'sub_any',
        },
      },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({
      contract: true,
      orgId: 'any-org',
      customerId: 'cus_any',
      subscriptionId: 'sub_any',
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('reads the contract mark from the retrieved customer', async () => {
    retrieveCustomer.mockResolvedValue({
      id: 'cus_any',
      metadata: { billing_mode: 'contract', orgId: 'any-org' },
    });
    const invoice = { id: 'in_any', customer: 'cus_any' } as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: true, orgId: 'any-org', customerId: 'cus_any' });
    expect(retrieveSubscription).not.toHaveBeenCalled();
  });

  it('reads the contract mark from the billing row when Stripe metadata has none', async () => {
    retrieveCustomer.mockResolvedValue({ id: 'cus_any', metadata: { orgId: 'any-org' } });
    retrieveSubscription.mockResolvedValue({ id: 'sub_any', metadata: { orgId: 'any-org' } });
    readBillingRow.mockResolvedValue({
      subscriptionStatus: SubscriptionStatus.Manual,
      billingMode: BillingMode.Contract,
    });
    const invoice = {
      id: 'in_any',
      customer: 'cus_any',
      parent: { subscription_details: { subscription: 'sub_any' } },
    } as unknown as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: true, orgId: 'any-org', subscriptionId: 'sub_any' });
    expect(readBillingRow).toHaveBeenCalledWith('any-org');
  });

  it('is not a contract for a self-serve invoice', async () => {
    retrieveCustomer.mockResolvedValue({
      id: 'cus_any',
      metadata: { orgId: 'any-org' },
    });
    readBillingRow.mockResolvedValue({ subscriptionStatus: SubscriptionStatus.Active });
    const invoice = { id: 'in_any', customer: 'cus_any' } as Stripe.Invoice;

    await expect(
      classifyContractInvoice(invoice, { retrieveCustomer, retrieveSubscription, readBillingRow }),
    ).resolves.toMatchObject({ contract: false, orgId: 'any-org' });
  });
});
