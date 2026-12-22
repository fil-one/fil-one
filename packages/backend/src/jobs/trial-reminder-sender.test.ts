import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  ScanCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { OrgRole, SubscriptionStatus, TB_BYTES } from '@filone/shared';
import type { sendMail } from '../lib/mailer.ts';

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    UserInfoTable: { name: 'UserInfoTable' },
  },
}));

const mockSendMail = vi.fn<typeof sendMail>();
vi.mock('../lib/mailer.ts', () => ({
  sendMail: (...args: Parameters<typeof sendMail>) => mockSendMail(...args),
}));

const mockIsOrgDeletedOrDeleting = vi.fn();
vi.mock('../lib/org-profile.ts', () => ({
  isOrgDeletedOrDeleting: (orgId: string) => mockIsOrgDeletedOrDeleting(orgId),
}));

const mockReadUserProfile = vi.fn();
vi.mock('../lib/user-profile.ts', () => ({
  readUserProfile: (userId: string) => mockReadUserProfile(userId),
}));

const mockListMembers = vi.fn();
vi.mock('../lib/org-membership.ts', () => ({
  listMembers: (orgId: string) => mockListMembers(orgId),
}));

const ddbMock = mockClient(DynamoDBClient);

import { sendTrialReminders } from './trial-reminder-sender.ts';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-12-01T10:00:00.000Z');
const HALFWAY = START + 15 * DAY + 60 * 60 * 1000;
// An hour into the grace period, when the trial-ended notice is due
const TRIAL_ENDED = START + 30 * DAY + 60 * 60 * 1000;

function row(overrides: Record<string, unknown> = {}) {
  return marshall(
    {
      pk: 'ORG#org-1',
      sk: 'SUBSCRIPTION',
      orgId: 'org-1',
      userId: 'user-1',
      subscriptionStatus: SubscriptionStatus.Trialing,
      trialStartedAt: new Date(START).toISOString(),
      trialEndsAt: new Date(START + 30 * DAY).toISOString(),
      ...overrides,
    },
    { convertClassInstanceToMap: true },
  );
}

function updates() {
  return ddbMock.commandCalls(UpdateItemCommand).map((call) => call.args[0].input);
}

beforeEach(() => {
  ddbMock.reset();
  mockSendMail.mockReset().mockResolvedValue({ sent: true });
  mockIsOrgDeletedOrDeleting.mockReset().mockResolvedValue(false);
  mockReadUserProfile.mockReset().mockResolvedValue({ email: 'owner@example.com' });
  mockListMembers.mockReset().mockResolvedValue([]);
  ddbMock.on(UpdateItemCommand).resolves({});
});

describe('sendTrialReminders', () => {
  it('claims the due reminder on the row, then sends it to the trial owner', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });

    const summary = await sendTrialReminders(HALFWAY);

    expect({ summary, claims: updates(), mails: mockSendMail.mock.calls }).toMatchObject({
      summary: { outcomes: { sent: 1 } },
      claims: [
        {
          UpdateExpression: expect.stringContaining('ADD trialRemindersSent :reminder'),
          ConditionExpression: expect.stringContaining('NOT contains(trialRemindersSent, :name)'),
          ExpressionAttributeValues: { ':reminder': { SS: ['halfway'] } },
        },
      ],
      mails: [
        [
          { to: 'owner@example.com', subject: expect.stringMatching(/^Halfway/) },
          expect.anything(),
        ],
      ],
    });
  });

  it('only scans rows that started a trial and are not deleted', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    await sendTrialReminders(HALFWAY);
    const filter = ddbMock.commandCalls(ScanCommand)[0]?.args[0].input.FilterExpression;
    expect(filter).toContain('attribute_exists(trialEndsAt)');
    expect(filter).toContain('attribute_not_exists(deletedAt)');
  });

  it('sends nothing for a reminder already recorded', async () => {
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [row({ trialRemindersSent: new Set(['halfway']) })] });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ not_due: 1 });
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('sends nothing when the row refuses the claim', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });
    ddbMock.on(UpdateItemCommand).rejects(
      new ConditionalCheckFailedException({
        message: 'claimed',
        $metadata: {},
      }),
    );

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ claim_refused: 1 });
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a trialing org',
      HALFWAY,
      {},
      {
        condition: 'attribute_not_exists(gracePeriodEndsAt)',
        values: { ':status': { S: SubscriptionStatus.Trialing } },
      },
    ],
    [
      'an org in its grace period',
      TRIAL_ENDED,
      {
        subscriptionStatus: SubscriptionStatus.GracePeriod,
        gracePeriodEndsAt: new Date(START + 37 * DAY).toISOString(),
      },
      {
        condition: 'gracePeriodEndsAt = :graceEndsAt',
        values: {
          ':status': { S: SubscriptionStatus.GracePeriod },
          ':graceEndsAt': { S: new Date(START + 37 * DAY).toISOString() },
        },
      },
    ],
  ])(
    'claims only while the billing state is the one it scanned, for %s',
    async (_case, now, overrides, expected) => {
      ddbMock.on(ScanCommand).resolves({ Items: [row(overrides)] });

      await sendTrialReminders(now);

      const [claim] = updates();
      expect(claim).toMatchObject({
        ConditionExpression: expect.stringContaining(
          `subscriptionStatus = :status AND trialEndsAt = :trialEndsAt AND ${expected.condition}`,
        ),
        ExpressionAttributeValues: {
          ':trialEndsAt': { S: new Date(START + 30 * DAY).toISOString() },
          ...expected.values,
        },
      });
    },
  );

  it('gives the claim back when SendGrid refuses, so the next run retries', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });
    mockSendMail.mockResolvedValue({
      sent: false,
      reason: 'rejected',
      status: 500,
      body: '',
    });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ send_failed: 1 });
    const [, release] = updates();
    expect(release?.UpdateExpression).toBe('DELETE trialRemindersSent :reminder');
    expect(release?.ExpressionAttributeValues?.[':reminder']).toEqual({
      SS: ['halfway'],
    });
  });

  it('keeps the claim on a stage that sends no mail', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });
    mockSendMail.mockResolvedValue({
      sent: false,
      reason: 'stage_sends_no_mail',
    });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ stage_sends_no_mail: 1 });
    expect(updates()).toHaveLength(1);
  });

  it('skips an org that is being deleted', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });
    mockIsOrgDeletedOrDeleting.mockResolvedValue(true);

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ org_deleting: 1 });
    expect(updates()).toHaveLength(0);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('skips an owner with no address on their profile, without claiming', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });
    mockReadUserProfile.mockResolvedValue({});

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ no_email: 1 });
    expect(updates()).toHaveLength(0);
  });

  it('sends nothing to an org that upgraded', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [row({ subscriptionStatus: SubscriptionStatus.Active })],
    });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ not_due: 1 });
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('counts a failure and carries on with the next org', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [row(), row({ pk: 'ORG#org-2', orgId: 'org-2', userId: 'user-2' })],
    });
    mockReadUserProfile
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ email: 'two@example.com' });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.failed).toBe(1);
    expect(summary.outcomes).toEqual({ sent: 1 });
  });

  describe('a notice about losing access', () => {
    function graceRow() {
      return row({ subscriptionStatus: SubscriptionStatus.GracePeriod });
    }

    function sentTo() {
      return mockSendMail.mock.calls.map(([message]) => message.to);
    }

    beforeEach(() => {
      ddbMock.on(ScanCommand).resolves({ Items: [graceRow()] });
      mockReadUserProfile.mockImplementation((userId: string) =>
        Promise.resolve({ email: `${userId}@example.com` }),
      );
    });

    it('goes to every current Owner', async () => {
      mockListMembers.mockResolvedValue([
        { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'other-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'any-admin', role: OrgRole.Admin },
      ]);

      await sendTrialReminders(TRIAL_ENDED);

      expect(sentTo()).toStrictEqual(['any-owner@example.com', 'other-owner@example.com']);
    });

    it('goes to the member who started the trial when the org has no Owner', async () => {
      await sendTrialReminders(TRIAL_ENDED);

      expect(sentTo()).toStrictEqual(['user-1@example.com']);
    });

    it('keeps the claim when one Owner gets it and another does not', async () => {
      mockListMembers.mockResolvedValue([
        { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'other-owner', role: OrgRole.Owner },
      ]);
      mockSendMail
        .mockResolvedValueOnce({ sent: true })
        .mockResolvedValueOnce({ sent: false, reason: 'request_failed' });

      const summary = await sendTrialReminders(TRIAL_ENDED);

      // Only the claim: no update gives it back
      expect({ outcomes: summary.outcomes, updates: updates().length }).toStrictEqual({
        outcomes: { sent: 1 },
        updates: 1,
      });
    });
  });

  it('sends a trial-phase email to the Owners once the member who started the trial has left', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row({ userId: 'trial-starter' })] });
    mockReadUserProfile.mockImplementation((userId: string) =>
      Promise.resolve({ email: `${userId}@example.com` }),
    );
    mockListMembers.mockResolvedValue([
      { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
      { orgId: 'org-1', userId: 'any-admin', role: OrgRole.Admin },
    ]);

    await sendTrialReminders(HALFWAY);

    expect(mockSendMail.mock.calls.map(([message]) => message)).toMatchObject([
      {
        to: 'any-owner@example.com',
        html: expect.stringContaining('an Owner of a Fil One organization'),
      },
    ]);
  });

  it('records a reminder about a deadline under that deadline', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row()] });

    await sendTrialReminders(TRIAL_ENDED);

    const sentKey = `trial_ended#${(START + 30 * DAY) / 1000}`;
    expect(updates()).toMatchObject([
      { ExpressionAttributeValues: { ':reminder': { SS: [sentKey] }, ':name': { S: sentKey } } },
    ]);
  });

  it("names the account's own caps when the row overrides them", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [row({ trialStorageLimitBytes: 3 * TB_BYTES, trialEgressLimitBytes: 5 * TB_BYTES })],
    });

    await sendTrialReminders(START);

    expect(mockSendMail.mock.calls.map(([message]) => message.text)).toStrictEqual([
      expect.stringContaining('3 TB of storage and 5 TB of downloads'),
    ]);
  });

  it('sends a trial-phase email only to the member who started the trial', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [row({ userId: 'trial-starter' })] });
    mockReadUserProfile.mockImplementation((userId: string) =>
      Promise.resolve({ email: `${userId}@example.com` }),
    );
    mockListMembers.mockResolvedValue([
      { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
      { orgId: 'org-1', userId: 'trial-starter', role: OrgRole.Admin },
    ]);

    await sendTrialReminders(HALFWAY);

    expect(mockSendMail.mock.calls.map(([message]) => message.to)).toStrictEqual([
      'trial-starter@example.com',
    ]);
  });
});
