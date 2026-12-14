import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  alertContractBillingIssue,
  ContractBillingAlertKind,
  formatContractBillingAlert,
} from './contract-billing-alert.ts';

function textBody(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') return body;
  throw new Error('Slack request body was not text.');
}

const token = 'xoxb-000000000000-YOUR_BOT_TOKEN_HERE';
const userId = 'U0123456789';

const alert = {
  kind: ContractBillingAlertKind.InvoiceOverdue,
  eventType: 'invoice.overdue',
  orgId: 'any-org',
  invoiceId: 'in_any',
};

describe('formatContractBillingAlert', () => {
  it('names the billing row, both subscription ids, and the customer', () => {
    expect(
      formatContractBillingAlert({
        kind: ContractBillingAlertKind.ReplacementSubscription,
        eventType: 'customer.subscription.updated',
        orgId: 'org-row',
        customerId: 'cus_row',
        subscriptionId: 'sub_new',
        storedSubscriptionId: 'sub_old',
      }),
    ).toBe(
      [
        'Contract billing alert',
        'Kind: replacement_subscription',
        'Event: customer.subscription.updated',
        'Org: org-row',
        'Customer: cus_row',
        'Subscription: sub_new',
        'Row subscription: sub_old',
      ].join('\n'),
    );
  });
});

describe('alertContractBillingIssue', () => {
  afterEach(() => {
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_ALERTS_DM_USER_ID;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('logs the alert and skips the post when either Slack env var is unset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    process.env.SLACK_BOT_TOKEN = token;

    await alertContractBillingIssue(alert);

    expect(warn).toHaveBeenCalledWith('[contract-billing] alert', alert);
    expect(warn).not.toHaveBeenCalledWith('[contract-billing] slack dm skipped', expect.anything());
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('logs the alert and skips the post when the deploy placeholder is still in place', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    process.env.SLACK_BOT_TOKEN = 'unset';
    process.env.SLACK_ALERTS_DM_USER_ID = 'unset';

    await alertContractBillingIssue(alert);

    expect(warn).toHaveBeenCalledWith('[contract-billing] alert', alert);
    expect(warn).not.toHaveBeenCalledWith('[contract-billing] slack dm skipped', expect.anything());
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts chat.postMessage to the configured user when both env vars are set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.SLACK_BOT_TOKEN = token;
    process.env.SLACK_ALERTS_DM_USER_ID = userId;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchImpl);

    await alertContractBillingIssue(alert);

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://slack.com/api/chat.postMessage');
    expect(JSON.parse(textBody(init?.body))).toMatchObject({
      channel: userId,
      text: expect.stringContaining('Org: any-org'),
    });
  });

  it('logs a Slack rejection and does not throw or repeat the token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.SLACK_BOT_TOKEN = token;
    process.env.SLACK_ALERTS_DM_USER_ID = userId;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), { status: 200 }),
      ),
    );

    await expect(alertContractBillingIssue(alert)).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      '[contract-billing] slack dm failed',
      expect.stringContaining('channel_not_found'),
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain(token);
  });
});
