import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import { sstResourceMock } from '../test/sst-resource-mock.ts';

vi.mock('sst', () => sstResourceMock({ SendGridApiKey: { value: 'test-sendgrid-key' } }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

import { sendEncryptionBetaWaitlistEmail } from './encryption-beta-waitlist-email.ts';

const ORIGINAL_ENV = { ...process.env };

interface SendGridPayload {
  personalizations: Array<{ to: Array<{ email: string }> }>;
  subject: string;
  content: Array<{ type: string; value: string }>;
}

function sentPayload(): SendGridPayload {
  return JSON.parse(mockFetch.mock.calls[0]![1]!.body as string) as SendGridPayload;
}

function sentContent(type: 'text/plain' | 'text/html'): string {
  return sentPayload().content.find((c) => c.type === type)!.value;
}

describe('sendEncryptionBetaWaitlistEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FILONE_STAGE = Stage.Production;
    mockFetch.mockResolvedValue(new Response('', { status: 202 }));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('sends the confirmation to the address that signed up', async () => {
    await expect(
      sendEncryptionBetaWaitlistEmail({ to: 'any@example.com', name: 'any-name' }),
    ).resolves.toStrictEqual({ sent: true });

    expect(sentPayload()).toMatchObject({
      personalizations: [{ to: [{ email: 'any@example.com' }] }],
      subject: "You're on the Fil One client-side encryption beta waitlist",
    });
  });

  it('escapes the name in the HTML, since a website visitor typed it', async () => {
    await sendEncryptionBetaWaitlistEmail({ to: 'any@example.com', name: '<b>Ada</b>' });

    expect(sentContent('text/html')).toContain('Hi &lt;b&gt;Ada&lt;&#x2F;b&gt;,');
    expect(sentContent('text/html')).not.toContain('<b>Ada</b>');
  });

  it('greets by name in the plain-text part', async () => {
    await sendEncryptionBetaWaitlistEmail({ to: 'any@example.com', name: 'Ada' });

    expect(sentContent('text/plain')).toMatch(/^Hi Ada,\n/);
  });
});
