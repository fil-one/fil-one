import { describe, expect, it, vi } from 'vitest';

import { postSlackDm, resolveSlackDm } from './slack-dm.ts';

const token = 'xoxb-000000000000-YOUR_BOT_TOKEN_HERE';
const userId = 'U0123456789';

function textBody(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') return body;
  throw new Error('Slack request body was not text.');
}

describe('resolveSlackDm', () => {
  it('requires a bot token and a user id, and does not echo either', () => {
    expect(resolveSlackDm({})).toMatchObject({
      ok: false,
      unset: true,
      reason: 'SLACK_BOT_TOKEN is not set.',
    });
    expect(resolveSlackDm({ SLACK_BOT_TOKEN: token })).toMatchObject({
      ok: false,
      unset: true,
      reason: 'SLACK_ALERTS_DM_USER_ID is not set.',
    });
    expect(
      resolveSlackDm({ SLACK_BOT_TOKEN: 'unset', SLACK_ALERTS_DM_USER_ID: 'unset' }),
    ).toMatchObject({
      ok: false,
      unset: true,
      reason: 'SLACK_BOT_TOKEN is not set.',
    });
    expect(
      resolveSlackDm({ SLACK_BOT_TOKEN: token, SLACK_ALERTS_DM_USER_ID: '  unset  ' }),
    ).toMatchObject({
      ok: false,
      unset: true,
      reason: 'SLACK_ALERTS_DM_USER_ID is not set.',
    });
    const rejected = resolveSlackDm({
      SLACK_BOT_TOKEN: 'https://hooks.slack.com/services/T/B/SECRET',
      SLACK_ALERTS_DM_USER_ID: 'C0123456789',
    });
    expect(rejected).toMatchObject({ ok: false, unset: false });
    if (!rejected.ok) {
      expect(rejected.reason).not.toContain('SECRET');
      expect(rejected.reason).not.toContain('C0123456789');
    }
    expect(
      resolveSlackDm({ SLACK_BOT_TOKEN: `  ${token}  `, SLACK_ALERTS_DM_USER_ID: userId }),
    ).toStrictEqual({
      ok: true,
      token,
      userId,
    });
  });
});

describe('postSlackDm', () => {
  it('posts chat.postMessage to the user id', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('https://slack.com/api/chat.postMessage');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
      expect(JSON.parse(textBody(init?.body))).toStrictEqual({
        channel: userId,
        text: 'Contract billing alert',
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await postSlackDm(token, userId, 'Contract billing alert', fetchImpl);

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('rejects a Slack error without the token', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), { status: 200 }),
    );

    await expect(postSlackDm(token, userId, 'hello', fetchImpl)).rejects.toThrow(
      'channel_not_found',
    );
    await expect(postSlackDm(token, userId, 'hello', fetchImpl)).rejects.not.toThrow(token);
  });
});
