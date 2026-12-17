import { describe, expect, it } from 'vitest';

import {
  contractAnchor,
  contractCharges,
  hashContractPreview,
} from './contract-conversion-charges.ts';
import {
  parseConversionRequest,
  type CanonicalContractTerms,
} from './contract-conversion-terms.ts';

const NOW = new Date('2026-12-15T18:00:00.000Z');

function terms(overrides: Partial<CanonicalContractTerms> = {}): CanonicalContractTerms {
  return {
    amountCents: '120000',
    currency: 'usd',
    billingCadence: 'monthly',
    contractStartDate: '2026-12-15',
    contractEndDate: '2028-01-01',
    autoRenew: true,
    proration: 'create_prorations',
    overageEnabled: true,
    overageCentsPerTbMonth: null,
    collectionMethod: 'charge_automatically',
    stripeSubscriptionId: null,
    daysUntilDue: null,
    stopDate: null,
    orderFormUrl: 'https://example.com/order',
    ...overrides,
  };
}

const extras = {
  billingEmail: null,
  taxId: null,
  capTb: '10',
  feeKind: 'flat' as const,
  feeTiming: 'advance' as const,
  firstPeriod: 'stub' as const,
  termYears: 1 as const,
};

describe('contract anchor', () => {
  it('anchors a mid-month signup on the next 1st at 08:00 Phoenix and prorates the stub by days', () => {
    const anchor = contractAnchor(NOW);
    expect(anchor).toStrictEqual({
      anchorAt: '2027-01-01T15:00:00.000Z',
      signingDate: '2026-12-15',
      stubDays: 17,
      daysInMonth: 31,
    });
    const charges = contractCharges(terms(), extras, anchor, NOW);
    expect(charges.stubFeeCents).toBe('65806');
    expect(charges.stubIncludedTb).toBe('10');
    expect(charges.firstInvoice.lines[0]?.description).toBe(
      'Contract fee for the rest of the signing month (17/31 days), includes 10 TB',
    );
    const withoutOverage = contractCharges(
      terms({ overageEnabled: false, overageCentsPerTbMonth: null }),
      extras,
      anchor,
      NOW,
    );
    expect(withoutOverage.stubFeeCents).toBe('65806');
    expect(withoutOverage.stubIncludedTb).toBe('5.483871');
    expect(withoutOverage.firstInvoice.lines[0]?.description).toBe(
      'Contract fee for the rest of the signing month (17/31 days)',
    );
  });

  it('has no stub on the 1st at or before 08:00 Phoenix', () => {
    expect(contractAnchor(new Date('2026-12-01T14:00:00.000Z'))).toMatchObject({
      anchorAt: '2026-12-01T15:00:00.000Z',
      stubDays: 0,
    });
    expect(contractAnchor(new Date('2026-12-01T15:00:00.000Z'))).toMatchObject({
      anchorAt: '2026-12-01T15:00:00.000Z',
      stubDays: 0,
    });
  });

  it('counts one millisecond after 08:00 Phoenix as after the anchor', () => {
    expect(contractAnchor(new Date('2026-12-01T15:00:00.000Z'))).toMatchObject({
      anchorAt: '2026-12-01T15:00:00.000Z',
      stubDays: 0,
    });
    expect(contractAnchor(new Date('2026-12-01T15:00:00.001Z'))).toMatchObject({
      anchorAt: '2027-01-01T15:00:00.000Z',
      stubDays: 31,
    });
  });

  it('uses a full-month stub one second after 08:00 Phoenix on the 1st', () => {
    expect(contractAnchor(new Date('2026-12-01T15:00:01.000Z'))).toMatchObject({
      anchorAt: '2027-01-01T15:00:00.000Z',
      stubDays: 31,
    });
  });

  it('bills a yearly contract the prorated stub now and the full year on the 1st', () => {
    const anchor = contractAnchor(NOW);
    const charges = contractCharges(terms({ billingCadence: 'annual' }), extras, anchor, NOW);
    expect(charges.stubFeeCents).toBe('5484');
    expect(charges.firstInvoice.amountCents).toBe('5484');
    expect(charges.nextAutomatic).toStrictEqual({
      at: '2027-01-01T15:00:00.000Z',
      amountCents: '120000',
      description: 'Contract fee for the year from the 1st',
    });
  });
});

describe('overage rate and billing mode', () => {
  it('uses the flat fee divided by the cap when the terms do not name a rate', () => {
    const charges = contractCharges(terms(), extras, contractAnchor(NOW), NOW);
    expect(charges.overageCentsPerTbMonth).toBe('12000');
    expect(charges.billingMode).toBe(5);
  });

  it('uses the rate the terms name', () => {
    const charges = contractCharges(
      terms({ overageCentsPerTbMonth: '5000' }),
      extras,
      contractAnchor(NOW),
      NOW,
    );
    expect(charges.overageCentsPerTbMonth).toBe('5000');
  });

  it('prices mode 6 overage at zero and keeps the metered item in the plan', () => {
    const charges = contractCharges(
      terms({ overageEnabled: false, overageCentsPerTbMonth: null }),
      extras,
      contractAnchor(NOW),
      NOW,
    );
    expect(charges).toMatchObject({ billingMode: 6, overageCentsPerTbMonth: '0' });
  });

  it('changes the preview hash when the included allowance changes', () => {
    const anchor = contractAnchor(NOW);
    const charges = contractCharges(terms(), extras, anchor, NOW);
    const full = hashContractPreview(charges);
    const reduced = hashContractPreview({ ...charges, stubIncludedTb: '5.483871' });
    expect(full).not.toBe(reduced);
    expect(charges.stubFeeCents).not.toBe(charges.stubIncludedTb);
  });

  it('changes the preview hash when the overage rate changes', () => {
    const anchor = contractAnchor(NOW);
    const first = hashContractPreview(contractCharges(terms(), extras, anchor, NOW));
    const second = hashContractPreview(
      contractCharges(terms({ overageCentsPerTbMonth: '5000' }), extras, anchor, NOW),
    );
    expect(first).not.toBe(second);
  });
});

describe('parseConversionRequest', () => {
  const request = {
    orgId: 'any-org',
    mode: 'create',
    requester: { id: 'requester-1' },
    terms: terms(),
    billingEmail: null,
    taxId: null,
    capTb: '10',
    feeKind: 'flat',
    feeTiming: 'advance',
  };

  it('refuses arrears billing', () => {
    expect(() => parseConversionRequest({ ...request, feeTiming: 'arrears' }, NOW)).toThrow(
      expect.objectContaining({ code: 'arrears_not_supported' }),
    );
  });

  it('refuses a future service start', () => {
    expect(() =>
      parseConversionRequest(
        {
          ...request,
          terms: terms({ contractStartDate: '2027-01-02', contractEndDate: '2028-01-02' }),
        },
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'future_service_start' }));
  });

  it('allows a future start only for the approved comp', () => {
    expect(() =>
      parseConversionRequest(
        {
          ...request,
          mode: 'adopt',
          terms: terms({
            stripeSubscriptionId: 'sub_handbuilt',
            proration: 'none',
            contractStartDate: '2027-01-01',
            contractEndDate: '2028-01-01',
          }),
        },
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'future_service_start' }));
    const parsed = parseConversionRequest(
      {
        ...request,
        mode: 'adopt',
        firstPeriod: 'comp',
        terms: terms({
          stripeSubscriptionId: 'sub_handbuilt',
          proration: 'none',
          contractStartDate: '2027-01-01',
          contractEndDate: '2028-01-01',
        }),
      },
      NOW,
    );
    expect(parsed.extras.firstPeriod).toBe('comp');
  });

  it('refuses an emailed invoice with no billing email and accepts a card without one', () => {
    expect(() =>
      parseConversionRequest(
        {
          ...request,
          billingEmail: null,
          terms: terms({ collectionMethod: 'send_invoice', daysUntilDue: 30 }),
        },
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'billing_email_required' }));
    expect(
      parseConversionRequest({ ...request, billingEmail: null }, NOW).extras.billingEmail,
    ).toBeNull();
  });

  it('refuses a missing collection method', () => {
    const without = terms();
    delete (without as { collectionMethod?: string }).collectionMethod;
    expect(() => parseConversionRequest({ ...request, terms: without }, NOW)).toThrow(
      expect.objectContaining({ code: 'collection_method_required' }),
    );
  });

  it('refuses a term that is not one, two, or three years', () => {
    expect(() => parseConversionRequest({ ...request, termYears: 0 }, NOW)).toThrow(
      expect.objectContaining({
        code: 'invalid_input',
        message: 'termYears must be 1, 2, or 3.',
      }),
    );
    expect(() => parseConversionRequest({ ...request, termYears: 4 }, NOW)).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  });

  it('bills one period at a time across the term and stops a non-renewing contract at the term end', () => {
    const anchor = contractAnchor(NOW);
    const yearly = contractCharges(
      terms({
        billingCadence: 'annual',
        autoRenew: false,
        stopDate: null,
        contractEndDate: '2030-01-01',
      }),
      { ...extras, termYears: 3 },
      anchor,
      NOW,
    );
    expect(yearly.termEndAt).toBe('2030-01-01T15:00:00.000Z');
    expect(yearly.cancelAt).toBe('2030-01-01T15:00:00.000Z');
    expect(yearly.renewalNoticeAt).toBe('2029-10-03T15:00:00.000Z');
    expect(yearly.termInvoices).toStrictEqual([
      { at: '2027-01-01T15:00:00.000Z', amountCents: '120000' },
      { at: '2028-01-01T15:00:00.000Z', amountCents: '120000' },
      { at: '2029-01-01T15:00:00.000Z', amountCents: '120000' },
    ]);
    expect(yearly.periodFeeCents).toBe('120000');
    const monthly = contractCharges(
      terms({ contractEndDate: '2029-01-01' }),
      { ...extras, termYears: 2 },
      anchor,
      NOW,
    );
    expect(monthly.termEndAt).toBe('2029-01-01T15:00:00.000Z');
    expect(monthly.cancelAt).toBeNull();
    expect(monthly.termInvoices).toHaveLength(24);
    expect(monthly.termInvoices[0]).toStrictEqual({
      at: '2027-01-01T15:00:00.000Z',
      amountCents: '120000',
    });
    expect(monthly.termInvoices[23]).toStrictEqual({
      at: '2028-12-01T15:00:00.000Z',
      amountCents: '120000',
    });
    const one = hashContractPreview(contractCharges(terms(), extras, anchor, NOW));
    const two = hashContractPreview(
      contractCharges(
        terms({ contractEndDate: '2029-01-01' }),
        { ...extras, termYears: 2 },
        anchor,
        NOW,
      ),
    );
    expect(one).not.toBe(two);
  });

  it('refuses quarterly and one-time cadences', () => {
    expect(() =>
      parseConversionRequest(
        { ...request, terms: { ...terms(), billingCadence: 'quarterly' } },
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'cadence_not_supported' }));
  });

  it('sets cancel_at only from a stop date inside the term', () => {
    const parsed = parseConversionRequest(
      {
        ...request,
        terms: terms({ autoRenew: false, stopDate: '2027-06-01' }),
      },
      NOW,
    );
    const charges = contractCharges(parsed.terms, parsed.extras, contractAnchor(NOW), NOW);
    expect(charges.cancelAt).toBe('2027-06-01T15:00:00.000Z');
    expect(charges.termEndAt).toBe('2028-01-01T15:00:00.000Z');
    expect(charges.termInvoices.every((invoice) => invoice.at < '2027-06-01T15:00:00.000Z')).toBe(
      true,
    );
    expect(charges.termInvoices).toHaveLength(5);
  });

  it('steps a term across Feb 29 2028 by the first of each month', () => {
    const anchor = contractAnchor(new Date('2028-01-15T18:00:00.000Z'));
    const charges = contractCharges(
      terms({
        contractStartDate: '2028-01-15',
        contractEndDate: '2029-02-01',
      }),
      extras,
      anchor,
      new Date('2028-01-15T18:00:00.000Z'),
    );
    expect(charges.termInvoices.map((invoice) => invoice.at)).toContain('2028-02-01T15:00:00.000Z');
    expect(charges.termInvoices.map((invoice) => invoice.at)).toContain('2028-03-01T15:00:00.000Z');
    expect(charges.termEndAt).toBe('2029-02-01T15:00:00.000Z');
  });

  it('shortens a two-year term when the stop is mid-term and refuses a stop before the anchor', () => {
    const anchor = contractAnchor(NOW);
    const stopped = contractCharges(
      terms({ autoRenew: false, stopDate: '2027-06-01', contractEndDate: '2029-01-01' }),
      { ...extras, termYears: 2 },
      anchor,
      NOW,
    );
    expect(stopped.termEndAt).toBe('2029-01-01T15:00:00.000Z');
    expect(stopped.cancelAt).toBe('2027-06-01T15:00:00.000Z');
    expect(stopped.termInvoices).toHaveLength(5);
    expect(stopped.termInvoices.at(-1)).toStrictEqual({
      at: '2027-05-01T15:00:00.000Z',
      amountCents: '120000',
    });
    expect(() =>
      contractCharges(
        terms({ autoRenew: false, stopDate: '2026-12-01', contractEndDate: '2028-01-01' }),
        extras,
        anchor,
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() =>
      contractCharges(
        terms({ autoRenew: false, stopDate: '2027-01-01', contractEndDate: '2028-01-01' }),
        extras,
        anchor,
        NOW,
      ),
    ).toThrow(expect.objectContaining({ message: expect.stringContaining('first paid period') }));
    expect(() =>
      contractCharges(
        terms({ autoRenew: false, stopDate: '2027-06-15', contractEndDate: '2028-01-01' }),
        extras,
        anchor,
        NOW,
      ),
    ).toThrow(expect.objectContaining({ message: expect.stringContaining('period boundary') }));
    const dayBefore = contractCharges(
      terms({ contractEndDate: '2027-12-31' }),
      extras,
      anchor,
      NOW,
    );
    expect(dayBefore.termEndAt).toBe('2028-01-01T15:00:00.000Z');
  });

  it('shows the following period when the first invoice is the whole period', () => {
    const now = new Date('2027-01-01T14:00:00.000Z');
    const anchor = contractAnchor(now);
    const charges = contractCharges(
      terms({ contractStartDate: '2027-01-01' }),
      extras,
      anchor,
      now,
    );
    expect(charges.firstInvoiceKind).toBe('full_period');
    expect(charges.nextAutomatic).toMatchObject({
      at: '2027-02-01T15:00:00.000Z',
      amountCents: '120000',
    });
    expect(charges.termInvoices[0]).toStrictEqual({
      at: anchor.anchorAt,
      amountCents: '120000',
    });
  });

  it('omits the next invoice when it falls on a non-renewing cancel date', () => {
    const now = new Date('2026-12-01T14:00:00.000Z');
    const anchor = contractAnchor(now);
    const annual = contractCharges(
      terms({
        billingCadence: 'annual',
        autoRenew: false,
        stopDate: null,
        contractStartDate: '2026-12-01',
        contractEndDate: '2027-12-01',
      }),
      extras,
      anchor,
      now,
    );
    expect(annual.nextAutomatic).toBeNull();
    expect(annual.cancelAt).toBe('2027-12-01T15:00:00.000Z');
    const monthlyNow = new Date('2027-01-01T14:00:00.000Z');
    const monthlyAnchor = contractAnchor(monthlyNow);
    const monthly = contractCharges(
      terms({
        autoRenew: false,
        stopDate: '2027-02-01',
        contractStartDate: '2027-01-01',
        contractEndDate: '2028-01-01',
      }),
      extras,
      monthlyAnchor,
      monthlyNow,
    );
    expect(monthly.nextAutomatic).toBeNull();
    expect(monthly.cancelAt).toBe('2027-02-01T15:00:00.000Z');
  });

  it('keeps a zero-rounded stub as a stub and dates a full period from the anchor', () => {
    const anchor = contractAnchor(NOW);
    const stub = contractCharges(
      terms({ amountCents: '1', billingCadence: 'annual' }),
      extras,
      anchor,
      NOW,
    );
    expect(stub.firstInvoiceKind).toBe('stub');
    expect(stub.stubFeeCents).toBe('0');
    const morning = new Date('2027-01-01T14:00:00.000Z');
    const morningAnchor = contractAnchor(morning);
    const full = contractCharges(
      terms({
        contractStartDate: '2027-01-01',
        collectionMethod: 'send_invoice',
        daysUntilDue: 15,
      }),
      extras,
      morningAnchor,
      morning,
    );
    expect(full.firstInvoiceKind).toBe('full_period');
    expect(full.firstInvoice.dueDate).toBe('2027-01-16T15:00:00.000Z');
  });
});
