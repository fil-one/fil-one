import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import { buildEvent } from '../test/lambda-test-utilities.ts';

const attio = vi.hoisted(() => ({
  assertPerson: vi.fn<() => Promise<string>>(),
  createListEntry: vi.fn<() => Promise<void>>(),
  addPersonNote: vi.fn<() => Promise<void>>(),
}));
const verifyTurnstileToken = vi.hoisted(() => vi.fn());
const addMarketingContact = vi.hoisted(() => vi.fn());
const emails = vi.hoisted(() => ({
  sendTrustRequestEmail: vi.fn(),
  sendHostApplyEmail: vi.fn(),
  sendPartnerApplyEmail: vi.fn(),
}));

vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  isAttioEnabled: (await importOriginal<typeof import('../lib/attio-client.ts')>()).isAttioEnabled,
  ...attio,
}));
vi.mock('../lib/turnstile.ts', () => ({ verifyTurnstileToken }));
vi.mock('../lib/sendgrid-marketing.ts', () => ({ addMarketingContact }));
vi.mock('../lib/form-follow-up-emails.ts', () => emails);

import * as contactSales from './submit-contact-sales.ts';
import * as hostApply from './submit-host-application.ts';
import * as partnerApply from './submit-partner-application.ts';
import * as supportRequest from './submit-support-request.ts';
import * as trustRequest from './submit-trust-request.ts';

const ORIGINAL_ENV = { ...process.env };
const RECEIVED = { statusCode: 200, body: JSON.stringify({ status: 'received' }) };

const common = {
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  consent: true,
  marketingOptIn: false,
  turnstileToken: 'any-token',
  source: { landingPage: 'https://filone.com/any-page' },
};

interface FormCase {
  name: string;
  baseHandler: (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;
  action: string;
  list: string;
  body: Record<string, unknown>;
  entryValues: Record<string, unknown>;
  followUp?: ReturnType<typeof vi.fn>;
}

const FORMS: FormCase[] = [
  {
    name: 'contact sales',
    baseHandler: contactSales.baseHandler,
    action: contactSales.CONTACT_SALES_TURNSTILE_ACTION,
    list: contactSales.CONTACT_SALES_ATTIO_LIST,
    body: { ...common, company: 'Analytical Engines', dataToStore: '10-100 TB', language: 'es' },
    entryValues: { data_to_store: '10-100 TB', source: 'Website', language: 'Spanish' },
  },
  {
    name: 'partner apply',
    baseHandler: partnerApply.baseHandler,
    action: partnerApply.PARTNER_APPLY_TURNSTILE_ACTION,
    list: partnerApply.PARTNER_APPLY_ATTIO_LIST,
    body: {
      ...common,
      company: 'Analytical Engines',
      jobTitle: 'CTO',
      companyWebsite: 'https://example.com',
      partnerType: 'technology',
      companySize: '11-50 employees',
    },
    entryValues: {
      partner_type: 'Technology partner',
      company_size: '11-50 employees',
      company_website: 'https://example.com',
      about_business: undefined,
    },
    followUp: emails.sendPartnerApplyEmail,
  },
  {
    name: 'host apply',
    baseHandler: hostApply.baseHandler,
    action: hostApply.HOST_APPLY_TURNSTILE_ACTION,
    list: hostApply.HOST_APPLY_ATTIO_LIST,
    body: { ...common, company: 'GPU Co', gpuFleetSize: 'Over 5,000 GPUs', startTimeline: 'Now' },
    entryValues: {
      gpu_locations: undefined,
      gpu_fleet_size: 'Over 5,000 GPUs',
      start_timeline: 'Now',
      about_platform: undefined,
    },
    followUp: emails.sendHostApplyEmail,
  },
  {
    name: 'trust request',
    baseHandler: trustRequest.baseHandler,
    action: trustRequest.TRUST_REQUEST_TURNSTILE_ACTION,
    list: trustRequest.TRUST_REQUEST_ATTIO_LIST,
    body: { ...common, company: 'Analytical Engines', documents: ['dpa', 'baa'], note: 'Soon' },
    entryValues: {
      documents_requested: [
        'Data processing agreement (DPA)',
        'Business Associate Agreement (BAA)',
      ],
      note: 'Soon',
    },
    followUp: emails.sendTrustRequestEmail,
  },
  {
    name: 'support',
    baseHandler: supportRequest.baseHandler,
    action: supportRequest.SUPPORT_TURNSTILE_ACTION,
    list: supportRequest.SUPPORT_ATTIO_LIST,
    body: {
      ...common,
      categories: ['BILLING_ISSUE', 'FEATURE_REQUEST'],
      description: 'Help',
      language: 'en',
    },
    entryValues: {
      categories: ['Billing issue', 'Feature request'],
      description: 'Help',
      source: 'Website',
      language: 'English',
    },
  },
];

function submit(form: FormCase, body: unknown) {
  return form.baseHandler(
    buildEvent({ method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  );
}

describe.each(FORMS)('$name form', (form) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.FILONE_STAGE = Stage.Production;
    verifyTurnstileToken.mockResolvedValue({ valid: true });
    attio.assertPerson.mockResolvedValue('any-record');
    attio.createListEntry.mockResolvedValue(undefined);
    attio.addPersonNote.mockResolvedValue(undefined);
    for (const send of Object.values(emails)) send.mockResolvedValue({ sent: true });
    addMarketingContact.mockResolvedValue({ added: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it('refuses a body that is not JSON', async () => {
    await expect(submit(form, '{not json')).resolves.toMatchObject({ statusCode: 400 });
  });

  it('refuses a submission without consent, before checking Turnstile', async () => {
    const result = await submit(form, { ...form.body, consent: false });

    expect(result).toMatchObject({ statusCode: 400 });
    expect(verifyTurnstileToken).not.toHaveBeenCalled();
  });

  it('answers a filled honeypot as received and writes nothing', async () => {
    await expect(submit(form, { ...form.body, website: 'x' })).resolves.toMatchObject(RECEIVED);

    expect(verifyTurnstileToken).not.toHaveBeenCalled();
    expect(attio.assertPerson).not.toHaveBeenCalled();
    for (const send of Object.values(emails)) expect(send).not.toHaveBeenCalled();
  });

  it("checks the token against this form's own action", async () => {
    await submit(form, form.body);

    expect(verifyTurnstileToken).toHaveBeenCalledWith('any-token', form.action);
  });

  it('refuses a token Turnstile rejects and writes nothing', async () => {
    verifyTurnstileToken.mockResolvedValue({ valid: false, reason: 'rejected', errorCodes: [] });

    await expect(submit(form, form.body)).resolves.toMatchObject({ statusCode: 400 });
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });

  it("saves the person, a new entry with the form's answers, and a note", async () => {
    await expect(submit(form, form.body)).resolves.toMatchObject(RECEIVED);

    expect(attio.assertPerson).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'ada@example.com', name: 'Ada Lovelace' }),
    );
    expect(attio.createListEntry).toHaveBeenCalledWith(form.list, 'any-record', form.entryValues);
    expect(attio.addPersonNote).toHaveBeenCalledWith(
      'any-record',
      expect.any(String),
      expect.stringContaining('Consent given'),
    );
  });

  if (form.followUp) {
    it('sends the follow-up email to the person', async () => {
      await submit(form, form.body);

      expect(form.followUp).toHaveBeenCalledWith({ to: 'ada@example.com', firstName: 'Ada' });
    });
  } else {
    it('sends no follow-up email', async () => {
      await submit(form, form.body);

      for (const send of Object.values(emails)) expect(send).not.toHaveBeenCalled();
    });
  }

  it('adds a visitor who opts in to the marketing list, and nobody else', async () => {
    await submit(form, form.body);
    expect(addMarketingContact).not.toHaveBeenCalled();

    await submit(form, { ...form.body, marketingOptIn: true });
    expect(addMarketingContact).toHaveBeenCalledWith({
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  it('answers 502 and sends nothing when Attio fails', async () => {
    attio.assertPerson.mockRejectedValue(new Error('attio down'));

    await expect(submit(form, form.body)).resolves.toMatchObject({ statusCode: 502 });
    for (const send of Object.values(emails)) expect(send).not.toHaveBeenCalled();
  });

  it('writes nothing to Attio on a stage without a key, and still answers received', async () => {
    process.env.FILONE_STAGE = 'any-dev-stage';

    await expect(submit(form, form.body)).resolves.toMatchObject(RECEIVED);
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });
});
