import { describe, expect, it } from 'vitest';

import { buildExtendTrialRequest, formatTrialChangeReport } from './extend-trial-cli.ts';

const INPUT = {
  orgId: 'any-org',
  reason: 'the customer asked for more time',
  actor: 'any-operator',
  execute: false,
};

describe('buildExtendTrialRequest', () => {
  it('builds a dry-run request that extends the current trial by the given days', () => {
    expect(buildExtendTrialRequest({ ...INPUT, days: '14' })).toStrictEqual({
      ok: true,
      request: {
        accountId: 'any-org',
        reason: 'the customer asked for more time',
        actor: { id: 'any-operator' },
        dryRun: true,
        extendDays: 14,
      },
    });
  });

  it('builds an apply request for the user-facing timestamp the caller named', () => {
    expect(
      buildExtendTrialRequest({
        ...INPUT,
        execute: true,
        trialEnd: '2026-08-01T00:00:00.000Z',
        actorEmail: 'ops@example.com',
      }),
    ).toStrictEqual({
      ok: true,
      request: {
        accountId: 'any-org',
        reason: 'the customer asked for more time',
        actor: { id: 'any-operator', email: 'ops@example.com' },
        dryRun: false,
        newTrialEnd: '2026-08-01T00:00:00.000Z',
      },
    });
  });

  it('refuses when both a day count and a trial end are given', () => {
    expect(
      buildExtendTrialRequest({
        ...INPUT,
        days: '7',
        trialEnd: '2026-08-01T00:00:00.000Z',
      }),
    ).toMatchObject({
      ok: false,
      refusal: 'Pass --days or --trial-end, not both.',
    });
  });

  it('refuses a blank reason', () => {
    expect(buildExtendTrialRequest({ ...INPUT, reason: '   ', days: '7' })).toMatchObject({
      ok: false,
      refusal: 'A reason is required.',
    });
  });

  it('refuses a trial end with no time zone', () => {
    expect(buildExtendTrialRequest({ ...INPUT, trialEnd: '2026-08-01' })).toMatchObject({
      ok: false,
      refusal: '--trial-end must be an ISO-8601 timestamp with a time zone.',
    });
  });
});

describe('formatTrialChangeReport', () => {
  it('prints the before and after dates and says Stripe adds 7 days of grace', () => {
    const report = formatTrialChangeReport({
      stage: 'staging',
      accountId: 'any-org',
      reason: 'the customer asked for more time',
      execute: false,
      result: {
        applied: false,
        before: {
          subscriptionStatus: 'trialing',
          trialEndsAt: '2026-06-15T00:00:00.000Z',
          stripeTrialEnd: '2026-06-22T00:00:00.000Z',
        },
        after: {
          subscriptionStatus: 'trialing',
          trialEndsAt: '2026-07-15T00:00:00.000Z',
          stripeTrialEnd: '2026-07-22T00:00:00.000Z',
        },
      },
    });

    expect(report).toContain('DRY-RUN');
    expect(report).toContain('trialEndsAt:        2026-06-15T00:00:00.000Z');
    expect(report).toContain('trialEndsAt:        2026-07-15T00:00:00.000Z');
    expect(report).toContain('stripeTrialEnd:     2026-07-22T00:00:00.000Z');
    expect(report).toContain('7 days');
    expect(report).not.toContain('sk_');
  });
});
