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
import type { enqueueMail } from '../lib/email-queue.ts';
import type { getOrgProfile } from '../lib/org-profile.ts';

vi.mock('sst', () => ({
  Resource: {
    BillingTable: { name: 'BillingTable' },
    UserInfoTable: { name: 'UserInfoTable' },
  },
}));

const mockEnqueueMail = vi.fn<typeof enqueueMail>();
vi.mock('../lib/email-queue.ts', () => ({
  enqueueMail: (...args: Parameters<typeof enqueueMail>) => mockEnqueueMail(...args),
}));

const mockIsOrgDeletedOrDeleting = vi.fn();
const mockGetOrgProfile = vi.fn<typeof getOrgProfile>();
vi.mock('../lib/org-profile.ts', () => ({
  getOrgProfile: (...args: Parameters<typeof getOrgProfile>) => mockGetOrgProfile(...args),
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

function buildSubscriptionRow(overrides: Record<string, unknown> = {}) {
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

function getUpdates() {
  return ddbMock.commandCalls(UpdateItemCommand).map((call) => call.args[0].input);
}

beforeEach(() => {
  ddbMock.reset();
  mockEnqueueMail.mockReset().mockResolvedValue(undefined);
  mockIsOrgDeletedOrDeleting.mockReset().mockResolvedValue(false);
  mockGetOrgProfile.mockReset().mockResolvedValue({ name: { S: 'Any Org' } });
  mockReadUserProfile
    .mockReset()
    .mockImplementation((userId: string) => Promise.resolve({ email: `${userId}@example.com` }));
  mockListMembers.mockReset().mockResolvedValue([]);
  ddbMock.on(UpdateItemCommand).resolves({});
});

describe('sendTrialReminders', () => {
  it('claims the due reminder on the row', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });

    await sendTrialReminders(HALFWAY);

    expect(getUpdates()).toMatchObject([
      {
        UpdateExpression: expect.stringContaining('ADD trialRemindersSent :reminder'),
        ConditionExpression: expect.stringContaining('NOT contains(trialRemindersSent, :name)'),
        ExpressionAttributeValues: { ':reminder': { SS: ['halfway'] } },
      },
    ]);
  });

  it('queues the email only once the claim has been written', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    const steps: string[] = [];
    ddbMock.on(UpdateItemCommand).callsFake(async () => {
      steps.push('claim started');
      // Long enough for a send that did not wait for the claim to come first
      await new Promise((resolve) => setTimeout(resolve, 5));
      steps.push('claim written');
      return {};
    });
    mockEnqueueMail.mockImplementation(async () => {
      steps.push('email queued');
    });

    await sendTrialReminders(HALFWAY);

    expect(steps).toStrictEqual(['claim started', 'claim written', 'email queued']);
  });

  it('queues the email with who it is for and when it goes out of date', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toStrictEqual({ queued: 1 });
    expect(mockEnqueueMail.mock.calls).toMatchObject([
      [
        {
          message: { to: 'user-1@example.com', subject: expect.stringMatching(/^Halfway/) },
          context: { logFields: { orgId: 'org-1', userId: 'user-1', reminder: 'halfway' } },
          // Halfway is day 15, and it stays worth sending for two days
          notAfter: new Date(START + 17 * DAY),
        },
      ],
    ]);
  });

  it('only scans rows that started a trial and are not deleted', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] });
    await sendTrialReminders(HALFWAY);
    const filter = ddbMock.commandCalls(ScanCommand)[0]?.args[0].input.FilterExpression;
    expect(filter).toContain('attribute_exists(trialEndsAt)');
    expect(filter).toContain('attribute_not_exists(deletedAt)');
  });

  it('queues nothing for a reminder already recorded', async () => {
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [buildSubscriptionRow({ trialRemindersSent: new Set(['halfway']) })] });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ not_due: 1 });
    expect(mockEnqueueMail).not.toHaveBeenCalled();
  });

  it('queues nothing when the row refuses the claim', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    ddbMock.on(UpdateItemCommand).rejects(
      new ConditionalCheckFailedException({
        message: 'claimed',
        $metadata: {},
      }),
    );

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ claim_refused: 1 });
    expect(mockEnqueueMail).not.toHaveBeenCalled();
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
      ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow(overrides)] });

      await sendTrialReminders(now);

      const [claim] = getUpdates();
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

  it('gives the claim back when the email cannot be queued, so the next run retries', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    mockEnqueueMail.mockRejectedValue(new Error('any SQS failure'));

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toStrictEqual({ queue_failed: 1 });
    expect(getUpdates()).toMatchObject([
      { UpdateExpression: expect.stringContaining('ADD trialRemindersSent') },
      {
        UpdateExpression: 'DELETE trialRemindersSent :reminder',
        ExpressionAttributeValues: { ':reminder': { SS: ['halfway'] } },
      },
    ]);
  });

  it('skips an org that is being deleted', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    mockIsOrgDeletedOrDeleting.mockResolvedValue(true);

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ org_deleting: 1 });
    expect(getUpdates()).toHaveLength(0);
    expect(mockEnqueueMail).not.toHaveBeenCalled();
  });

  it('skips a member with no address on their profile, without claiming', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    mockReadUserProfile.mockResolvedValue({});

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ no_email: 1 });
    expect(getUpdates()).toHaveLength(0);
  });

  it('queues nothing to an org that upgraded', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [buildSubscriptionRow({ subscriptionStatus: SubscriptionStatus.Active })],
    });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.outcomes).toEqual({ not_due: 1 });
    expect(mockEnqueueMail).not.toHaveBeenCalled();
  });

  it('counts a failure and carries on with the next org', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        buildSubscriptionRow(),
        buildSubscriptionRow({ pk: 'ORG#org-2', orgId: 'org-2', userId: 'user-2' }),
      ],
    });
    mockReadUserProfile
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ email: 'two@example.com' });

    const summary = await sendTrialReminders(HALFWAY);

    expect(summary.failed).toBe(1);
    expect(summary.outcomes).toEqual({ queued: 1 });
  });

  describe('a notice about losing access', () => {
    function buildGraceRow() {
      return buildSubscriptionRow({ subscriptionStatus: SubscriptionStatus.GracePeriod });
    }

    function getRecipientAddresses() {
      return mockEnqueueMail.mock.calls.map(([{ message }]) => message.to);
    }

    beforeEach(() => {
      ddbMock.on(ScanCommand).resolves({ Items: [buildGraceRow()] });
    });

    it('goes to every current Owner', async () => {
      mockListMembers.mockResolvedValue([
        { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'other-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'any-admin', role: OrgRole.Admin },
      ]);

      await sendTrialReminders(TRIAL_ENDED);

      expect(getRecipientAddresses()).toStrictEqual([
        'any-owner@example.com',
        'other-owner@example.com',
      ]);
    });

    it('goes to the member who started the trial when the org has no Owner', async () => {
      await sendTrialReminders(TRIAL_ENDED);

      expect(getRecipientAddresses()).toStrictEqual(['user-1@example.com']);
    });

    it('keeps the claim when the copy for one Owner is queued and the copy for another is not', async () => {
      mockListMembers.mockResolvedValue([
        { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
        { orgId: 'org-1', userId: 'other-owner', role: OrgRole.Owner },
      ]);
      mockEnqueueMail
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('any SQS failure'));

      const summary = await sendTrialReminders(TRIAL_ENDED);

      // Only the claim: no update gives it back
      expect({ outcomes: summary.outcomes, updates: getUpdates().length }).toStrictEqual({
        outcomes: { queued: 1 },
        updates: 1,
      });
    });
  });

  it("claims nothing when one Owner's profile cannot be read, so the next run retries", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    mockListMembers.mockResolvedValue([
      { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
      { orgId: 'org-1', userId: 'other-owner', role: OrgRole.Owner },
    ]);
    mockReadUserProfile
      .mockResolvedValueOnce({ email: 'any-owner@example.com' })
      .mockResolvedValueOnce(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const summary = await sendTrialReminders(TRIAL_ENDED);

    expect(summary).toMatchObject({ failed: 1, outcomes: {} });
    expect(getUpdates()).toHaveLength(0);
    expect(mockEnqueueMail).not.toHaveBeenCalled();
  });

  it('names in each email the organization it is about', async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        buildSubscriptionRow(),
        buildSubscriptionRow({ pk: 'ORG#org-2', orgId: 'org-2', userId: 'user-2' }),
      ],
    });
    mockGetOrgProfile.mockImplementation(async (orgId) => ({ name: { S: `Name of ${orgId}` } }));

    await sendTrialReminders(HALFWAY);

    expect(mockEnqueueMail.mock.calls.map(([{ message }]) => message)).toMatchObject([
      {
        to: 'user-1@example.com',
        text: expect.stringContaining('Organization: Name of org-1'),
      },
      {
        to: 'user-2@example.com',
        text: expect.stringContaining('Organization: Name of org-2'),
      },
    ]);
  });

  it("claims nothing when the organization's name cannot be read, so the next run retries", async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });
    mockGetOrgProfile.mockRejectedValue(new Error('any DynamoDB failure'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const summary = await sendTrialReminders(HALFWAY);

    expect({ summary, updates: getUpdates() }).toMatchObject({
      summary: { failed: 1, outcomes: {} },
      updates: [],
    });
    expect(mockEnqueueMail).not.toHaveBeenCalled();
  });

  it('sends a trial-phase email to the Owners once the member who started the trial has left', async () => {
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [buildSubscriptionRow({ userId: 'trial-starter' })] });
    mockListMembers.mockResolvedValue([
      { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
      { orgId: 'org-1', userId: 'any-admin', role: OrgRole.Admin },
    ]);

    await sendTrialReminders(HALFWAY);

    expect(mockEnqueueMail.mock.calls.map(([{ message }]) => message)).toMatchObject([
      {
        to: 'any-owner@example.com',
        html: expect.stringContaining('an Owner of a Fil One organization'),
      },
    ]);
  });

  it('records a reminder about a deadline under that deadline', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [buildSubscriptionRow()] });

    await sendTrialReminders(TRIAL_ENDED);

    const sentKey = `trial_ended#${(START + 30 * DAY) / 1000}`;
    expect(getUpdates()).toMatchObject([
      { ExpressionAttributeValues: { ':reminder': { SS: [sentKey] }, ':name': { S: sentKey } } },
    ]);
  });

  it("names the account's own caps when the row overrides them", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [
        buildSubscriptionRow({
          trialStorageLimitBytes: 3 * TB_BYTES,
          trialEgressLimitBytes: 5 * TB_BYTES,
        }),
      ],
    });

    await sendTrialReminders(START);

    expect(mockEnqueueMail.mock.calls.map(([{ message }]) => message.text)).toStrictEqual([
      expect.stringContaining('3 TB of storage and 5 TB of downloads'),
    ]);
  });

  it('sends a trial-phase email only to the member who started the trial', async () => {
    ddbMock
      .on(ScanCommand)
      .resolves({ Items: [buildSubscriptionRow({ userId: 'trial-starter' })] });
    mockListMembers.mockResolvedValue([
      { orgId: 'org-1', userId: 'any-owner', role: OrgRole.Owner },
      { orgId: 'org-1', userId: 'trial-starter', role: OrgRole.Admin },
    ]);

    await sendTrialReminders(HALFWAY);

    expect(mockEnqueueMail.mock.calls.map(([{ message }]) => message.to)).toStrictEqual([
      'trial-starter@example.com',
    ]);
  });
});
