import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSendMail = vi.fn();
vi.mock('./mailer.ts', () => ({
  sendMail: (...args: unknown[]) => mockSendMail(...args),
}));

import {
  FORM_REPLY_TO,
  sendHostApplyEmail,
  sendPartnerApplyEmail,
  sendTrustRequestEmail,
} from './form-follow-up-emails.ts';

const params = { to: 'ada@example.com', firstName: 'Ada' };

function sent(): { text: string; html: string; replyTo: string; subject: string } {
  return mockSendMail.mock.calls[0]?.[0];
}

beforeEach(() => {
  mockSendMail.mockReset().mockResolvedValue({ sent: true });
});

describe('form follow-up emails', () => {
  it.each([
    ['trust request', sendTrustRequestEmail],
    ['host application', sendHostApplyEmail],
    ['partner application', sendPartnerApplyEmail],
  ])('the %s email greets by name and replies to support', async (_, sendEmail) => {
    await sendEmail(params);
    expect(sent().text.startsWith('Hi Ada,')).toBe(true);
    expect(sent().html).toContain('Hi Ada,');
    expect(sent().replyTo).toBe(FORM_REPLY_TO);
  });

  it('greets "there" without a first name', async () => {
    await sendHostApplyEmail({ to: 'ada@example.com', firstName: '' });
    expect(sent().text.startsWith('Hi there,')).toBe(true);
  });

  it('links the trust center with a button and makes the security address clickable', async () => {
    await sendTrustRequestEmail(params);
    expect(sent().html).toContain('href="https:&#x2F;&#x2F;filone.com&#x2F;trust"');
    expect(sent().html).toContain('Visit the trust center');
    expect(sent().html).toContain('href="mailto:security@fil.one"');
    expect(sent().text).toContain('Visit the trust center: https://filone.com/trust');
    expect(sent().text).toContain('write to security@fil.one.');
  });

  it('links the console with a button and the docs inline', async () => {
    await sendPartnerApplyEmail(params);
    expect(sent().html).toContain('href="https:&#x2F;&#x2F;app.filone.com"');
    expect(sent().html).toContain('href="https:&#x2F;&#x2F;docs.filone.com"');
    expect(sent().text).toContain('our documentation (https://docs.filone.com)');
    expect(sent().text).toContain('Explore Fil One: https://app.filone.com');
  });

  it('escapes the first name in the HTML', async () => {
    await sendHostApplyEmail({ to: 'ada@example.com', firstName: '<b>Ada</b>' });
    expect(sent().html).not.toContain('<b>Ada</b>');
  });
});
