import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { EncryptionBetaWaitlistRequest } from '@filone/shared';
import { buildEvent } from '../test/lambda-test-utilities.ts';

const attio = vi.hoisted(() => ({
  assertPerson: vi.fn<() => Promise<string>>(),
  hasListEntry: vi.fn<() => Promise<boolean>>(),
  addListEntry: vi.fn<() => Promise<void>>(),
  addPersonNote: vi.fn<() => Promise<void>>(),
}));
const verifyTurnstileToken = vi.hoisted(() => vi.fn());
const sendEncryptionBetaWaitlistEmail = vi.hoisted(() => vi.fn());
const addMarketingContact = vi.hoisted(() => vi.fn());

vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  // The real stage check, so the tests below set the stage they describe.
  isAttioEnabled: (await importOriginal<typeof import('../lib/attio-client.ts')>()).isAttioEnabled,
  ...attio,
}));
vi.mock('../lib/turnstile.ts', () => ({ verifyTurnstileToken }));
vi.mock('../lib/encryption-beta-waitlist-email.ts', () => ({ sendEncryptionBetaWaitlistEmail }));
vi.mock('../lib/sendgrid-marketing.ts', () => ({ addMarketingContact }));

import {
  WAITLIST_ATTIO_LIST,
  WAITLIST_TURNSTILE_ACTION,
  baseHandler,
} from './join-encryption-beta-waitlist.ts';

const ORIGINAL_ENV = { ...process.env };

/** A submission the page would send; each test overrides what it is about. */
function buildSubmission(
  overrides: Partial<EncryptionBetaWaitlistRequest> = {},
): EncryptionBetaWaitlistRequest {
  return {
    email: 'any@example.com',
    name: 'any-name',
    consent: true,
    marketingOptIn: false,
    turnstileToken: 'any-token',
    source: { landingPage: 'https://filone.com/any-page' },
    ...overrides,
  };
}

function submit(body: unknown) {
  return baseHandler(
    buildEvent({ method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  );
}

const JOINED = { statusCode: 200, body: JSON.stringify({ status: 'joined' }) };

describe('join-encryption-beta-waitlist', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.FILONE_STAGE = Stage.Production;
    verifyTurnstileToken.mockResolvedValue({ valid: true });
    attio.assertPerson.mockResolvedValue('any-record');
    attio.hasListEntry.mockResolvedValue(false);
    sendEncryptionBetaWaitlistEmail.mockResolvedValue({ sent: true });
    addMarketingContact.mockResolvedValue({ added: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it('refuses a body that is not JSON', async () => {
    await expect(submit('{not json')).resolves.toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid JSON body.' }),
    });
  });

  it('refuses a signup without consent, before checking Turnstile', async () => {
    // Invalid: consent must be the literal `true`.
    const result = await submit({ ...buildSubmission(), consent: false });

    expect(result).toMatchObject({ statusCode: 400 });
    expect(JSON.parse(result.body!)).toMatchObject({
      message: 'Invalid request body.',
      issues: [{ path: ['consent'] }],
    });
    expect(verifyTurnstileToken).not.toHaveBeenCalled();
  });

  it('answers a filled honeypot as a signup and writes nothing', async () => {
    await expect(
      submit(buildSubmission({ website: 'https://any.example' })),
    ).resolves.toMatchObject(JOINED);

    expect(verifyTurnstileToken).not.toHaveBeenCalled();
    expect(attio.assertPerson).not.toHaveBeenCalled();
    expect(sendEncryptionBetaWaitlistEmail).not.toHaveBeenCalled();
  });

  it("checks the token against the waitlist form's action", async () => {
    await submit(buildSubmission({ turnstileToken: 'a-token' }));

    expect(verifyTurnstileToken).toHaveBeenCalledWith('a-token', WAITLIST_TURNSTILE_ACTION);
  });

  it('refuses a token Turnstile rejects and writes nothing', async () => {
    verifyTurnstileToken.mockResolvedValue({ valid: false, reason: 'rejected', errorCodes: [] });

    await expect(submit(buildSubmission())).resolves.toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'The spam check failed. Reload the page and try again.' }),
    });
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });

  it('answers 503 and writes nothing when Turnstile is unavailable', async () => {
    verifyTurnstileToken.mockResolvedValue({ valid: false, reason: 'unavailable' });

    await expect(submit(buildSubmission())).resolves.toMatchObject({ statusCode: 503 });
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });

  it('saves a first signup to Attio and emails a confirmation', async () => {
    await expect(
      submit(buildSubmission({ email: 'ada@example.com', name: 'Ada Lovelace' })),
    ).resolves.toMatchObject(JOINED);

    expect(attio.assertPerson).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'ada@example.com', name: 'Ada Lovelace' }),
    );
    expect(attio.addListEntry).toHaveBeenCalledWith(WAITLIST_ATTIO_LIST, 'any-record');
    expect(attio.addPersonNote).toHaveBeenCalledWith(
      'any-record',
      'Joined the client-side encryption beta waitlist',
      expect.any(String),
    );
    expect(sendEncryptionBetaWaitlistEmail).toHaveBeenCalledWith({
      to: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  it('records the consent time and where the visitor came from on the person', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z'), toFake: ['Date'] });
    try {
      await submit(
        buildSubmission({
          source: {
            landingPage: 'https://filone.com/any-page',
            referrer: 'https://any-referrer.example/',
            utmCampaign: 'any-campaign',
          },
        }),
      );
    } finally {
      vi.useRealTimers();
    }

    expect(attio.assertPerson).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          consentAt: '2026-12-09T12:00:00.000Z',
          landingPage: 'https://filone.com/any-page',
          referrer: 'https://any-referrer.example/',
          utmCampaign: 'any-campaign',
        }),
      }),
    );
  });

  it('records the opt-in time and text when the visitor ticks the communications box', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z'), toFake: ['Date'] });
    try {
      await submit(buildSubmission({ marketingOptIn: true }));
    } finally {
      vi.useRealTimers();
    }

    expect(attio.assertPerson).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({ marketingOptInAt: '2026-12-09T12:00:00.000Z' }),
      }),
    );
    expect(attio.addPersonNote).toHaveBeenCalledWith(
      'any-record',
      expect.any(String),
      expect.stringContaining(
        'Opted in 2026-12-09T12:00:00.000Z: "I agree to receive other communications from Fil One."',
      ),
    );
  });

  it('leaves an earlier opt-in alone when the visitor leaves the communications box unticked', async () => {
    await submit(buildSubmission({ marketingOptIn: false }));

    expect(attio.assertPerson).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({ marketingOptInAt: undefined }),
      }),
    );
    expect(attio.addPersonNote).toHaveBeenCalledWith(
      'any-record',
      expect.any(String),
      expect.not.stringContaining('Opted in'),
    );
  });

  it('adds a visitor who ticks the communications box to the marketing list', async () => {
    await submit(
      buildSubmission({ email: 'ada@example.com', name: 'Ada Lovelace', marketingOptIn: true }),
    );

    expect(addMarketingContact).toHaveBeenCalledWith({
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  it('keeps a visitor who leaves the communications box unticked off the marketing list', async () => {
    await submit(buildSubmission({ marketingOptIn: false }));

    expect(addMarketingContact).not.toHaveBeenCalled();
  });

  it('adds a repeat signup that now ticks the communications box to the marketing list', async () => {
    attio.hasListEntry.mockResolvedValue(true);

    await submit(buildSubmission({ marketingOptIn: true }));

    expect(addMarketingContact).toHaveBeenCalledTimes(1);
  });

  it('keeps a filled honeypot off the marketing list', async () => {
    await submit(buildSubmission({ website: 'https://any.example', marketingOptIn: true }));

    expect(addMarketingContact).not.toHaveBeenCalled();
  });

  it('answers a repeat signup the same way, without a second entry or email', async () => {
    attio.hasListEntry.mockResolvedValue(true);

    await expect(submit(buildSubmission())).resolves.toMatchObject(JOINED);

    expect(attio.addListEntry).not.toHaveBeenCalled();
    expect(attio.addPersonNote).not.toHaveBeenCalled();
    expect(sendEncryptionBetaWaitlistEmail).not.toHaveBeenCalled();
  });

  it('answers 502 and sends no email when Attio fails', async () => {
    attio.assertPerson.mockRejectedValue(new Error('any Attio failure'));

    await expect(submit(buildSubmission())).resolves.toMatchObject({
      statusCode: 502,
      body: JSON.stringify({ message: "We couldn't save your signup. Try again in a minute." }),
    });
    expect(sendEncryptionBetaWaitlistEmail).not.toHaveBeenCalled();
  });

  it('still answers joined when the confirmation email fails, since the signup is saved', async () => {
    sendEncryptionBetaWaitlistEmail.mockResolvedValue({ sent: false, reason: 'request_failed' });

    await expect(submit(buildSubmission())).resolves.toMatchObject(JOINED);
  });

  it('writes nothing to Attio on a stage without a key, and still sends the email', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await expect(submit(buildSubmission())).resolves.toMatchObject(JOINED);

    expect(attio.assertPerson).not.toHaveBeenCalled();
    expect(sendEncryptionBetaWaitlistEmail).toHaveBeenCalled();
  });
});
