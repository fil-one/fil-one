const SLACK_TIMEOUT_MS = 10_000;
const SLACK_POST_URL = 'https://slack.com/api/chat.postMessage';

/**
 * The value `sst.Secret` stores until an operator sets a real one.
 * Same placeholder as the Bucket Intelligence engine secrets: a stage can
 * deploy with it, and it is not a token or a user id.
 */
const SLACK_SECRET_PLACEHOLDER = 'unset';

export type ResolvedSlackDm =
  | { ok: true; token: string; userId: string }
  | { ok: false; unset: true; reason: string }
  | { ok: false; unset: false; reason: string };

/**
 * The Slack DM contract alerts use while that path is in testing.
 *
 * Both values come from the environment. A blank value and the deploy
 * placeholder `unset` count as missing. Neither value is written into the
 * reason, so a log line cannot carry the token or the user id.
 */
function configuredValue(value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed === SLACK_SECRET_PLACEHOLDER) return '';
  return trimmed;
}

export function resolveSlackDm(env: Record<string, string | undefined>): ResolvedSlackDm {
  const token = configuredValue(env.SLACK_BOT_TOKEN);
  const userId = configuredValue(env.SLACK_ALERTS_DM_USER_ID);
  if (!token) return { ok: false, unset: true, reason: 'SLACK_BOT_TOKEN is not set.' };
  if (!userId) return { ok: false, unset: true, reason: 'SLACK_ALERTS_DM_USER_ID is not set.' };
  if (!/^xoxb-[A-Za-z0-9_-]{10,}$/.test(token)) {
    return { ok: false, unset: false, reason: 'SLACK_BOT_TOKEN must be a Slack bot token.' };
  }
  if (!/^[UW][A-Z0-9]{8,32}$/.test(userId)) {
    return { ok: false, unset: false, reason: 'SLACK_ALERTS_DM_USER_ID must be a Slack user id.' };
  }
  return { ok: true, token, userId };
}

/**
 * Post plain text to one Slack user.
 *
 * `chat.postMessage` accepts the user id as the channel and opens the DM.
 * The thrown message names Slack's error code, not the token or the user id.
 */
export async function postSlackDm(
  token: string,
  userId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const resolved = resolveSlackDm({ SLACK_BOT_TOKEN: token, SLACK_ALERTS_DM_USER_ID: userId });
  if (!resolved.ok) throw new Error(resolved.reason);
  const response = await fetchImpl(SLACK_POST_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${resolved.token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel: resolved.userId, text }),
    signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    error?: unknown;
  } | null;
  if (!response.ok || body?.ok !== true) {
    const code =
      typeof body?.error === 'string' && /^[a-z0-9_]+$/.test(body.error)
        ? body.error
        : `HTTP ${response.status}`;
    throw new Error(`Slack DM was not accepted (${code}).`);
  }
}
