import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { MailResult } from '../lib/mailer.ts';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { NO_MEMBERSHIP, buildEvent } from '../test/lambda-test-utilities.ts';

const attio = vi.hoisted(() => ({
  assertPerson: vi.fn<() => Promise<string>>(),
  createListEntry: vi.fn<() => Promise<void>>(),
  addPersonNote: vi.fn<() => Promise<void>>(),
}));
const sendMail = vi.hoisted(() => vi.fn<() => Promise<MailResult>>());
const resolveOrgName = vi.hoisted(() => vi.fn<() => Promise<string>>());

vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  isAttioEnabled: (await importOriginal<typeof import('../lib/attio-client.ts')>()).isAttioEnabled,
  ...attio,
}));
vi.mock('../lib/mailer.ts', () => ({ sendMail }));
vi.mock('../lib/org-profile.ts', () => ({ resolveOrgName }));

import { baseHandler } from './submit-console-form.ts';

const ORIGINAL_ENV = { ...process.env };
const RECEIVED = { statusCode: 200, body: JSON.stringify({ status: 'received' }) };

function buildFormEvent(
  body: unknown,
  user: {
    email?: string;
    emailVerified?: boolean;
    name?: string;
    orgId?: string;
    membership?: typeof NO_MEMBERSHIP;
  } = {},
) {
  return buildEvent({
    method: 'POST',
    body: JSON.stringify(body),
    userInfo: { userId: 'any-user', orgId: 'org-1', email: 'login@example.com', ...user },
  });
}

const submitTo = (form: string) => (submission: AuthenticatedEvent) =>
  baseHandler({ ...submission, pathParameters: { form } });
const submitContactSales = submitTo('contact-sales');
const submitSupportRequest = submitTo('support');

/**
 * The org header named an org the caller has no membership row in. `as const`
 * keeps `membership` the exact marker value rather than any string.
 */
const NOT_A_MEMBER = { orgId: 'any-other-org', membership: NO_MEMBERSHIP } as const;

describe('console forms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.FILONE_STAGE = Stage.Production;
    attio.assertPerson.mockResolvedValue('any-record');
    attio.createListEntry.mockResolvedValue(undefined);
    attio.addPersonNote.mockResolvedValue(undefined);
    sendMail.mockResolvedValue({ sent: true });
    resolveOrgName.mockResolvedValue('Analytical Engines');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it.each(['any-unknown-form', 'constructor'])(
    'answers 404 and writes nothing for a form that does not exist: %s',
    async (form) => {
      await expect(submitTo(form)(buildFormEvent({}))).resolves.toMatchObject({
        statusCode: 404,
        body: JSON.stringify({ message: 'Unknown form.' }),
      });
      expect(attio.assertPerson).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no address', { email: undefined }],
    ['an unverified address', { emailVerified: false }],
  ])(
    'answers 403 and writes nothing for a login with %s, even when one is typed',
    async (_login, user) => {
      const body = { categories: ['PRODUCT_ISSUE'], message: 'Hi', email: 'typed@example.com' };

      await expect(submitSupportRequest(buildFormEvent(body, user))).resolves.toMatchObject({
        statusCode: 403,
        body: JSON.stringify({ message: 'Email verification required' }),
      });
      expect(attio.assertPerson).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['contact-sales', 'an address, which it does not ask for', { name: 'any', email: 'a@b.co' }],
    ['contact-sales', 'no name', { message: 'Hi' }],
    ['support', 'no category', { categories: [], message: 'Hi' }],
    ['support', 'a blank message', { categories: ['PRODUCT_ISSUE'], message: ' ' }],
  ])('answers 400 and writes nothing for a %s body with %s', async (form, _problem, body) => {
    const result = await submitTo(form)(buildFormEvent(body));

    expect(result).toMatchObject({
      statusCode: 400,
      body: expect.stringContaining('Invalid request body.'),
    });
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });

  it('answers 400 and writes nothing for a body that is not JSON', async () => {
    await expect(
      submitContactSales({ ...buildFormEvent({}), body: 'any text' }),
    ).resolves.toMatchObject({
      statusCode: 400,
      body: JSON.stringify({ message: 'Invalid JSON body.' }),
    });
    expect(attio.assertPerson).not.toHaveBeenCalled();
  });

  it('never lets typed text open a line that looks like the session wrote it', async () => {
    const forged = 'Ada\n\nFil One organization ID: any-victim';

    await submitContactSales(
      buildFormEvent({ name: forged, company: forged, message: forged }, NOT_A_MEMBER),
    );

    expect(attio.addPersonNote).toHaveBeenCalledWith(
      'any-record',
      'Contact sales (console)',
      [
        'Contact name: Ada Fil One organization ID: any-victim',
        'Company: Ada Fil One organization ID: any-victim',
        'How can we help: Ada\n> \n> Fil One organization ID: any-victim',
      ].join('\n\n'),
    );
  });

  describe('contact sales', () => {
    const body = { name: 'Ada Lovelace', company: 'AE', message: 'Hi' };

    it('saves the signed-in person on the contact sales list, marked as console', async () => {
      await expect(
        submitContactSales(buildFormEvent(body, { name: 'Any Login' })),
      ).resolves.toMatchObject(RECEIVED);

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: 'Any Login',
        attributes: {},
      });
      expect(attio.createListEntry).toHaveBeenCalledWith('contact_sales', 'any-record', {
        message: 'Hi',
        source: 'Console',
        language: 'English',
      });
    });

    it('keeps the typed name in the note, for sales to address', async () => {
      await submitContactSales(buildFormEvent(body, { name: 'Any Login' }));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Contact sales (console)',
        [
          'Fil One organization ID: org-1',
          'Contact name: Ada Lovelace',
          'Company: AE',
          'How can we help: Hi',
        ].join('\n\n'),
      );
    });

    it("leaves the name out, rather than taking the contact's, when the login has no name", async () => {
      await submitContactSales(buildFormEvent(body, { name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: '',
        attributes: {},
      });
    });

    it('leaves the organization out of the note when the sender is not a member of it', async () => {
      await submitContactSales(buildFormEvent(body, { name: 'Any Login', ...NOT_A_MEMBER }));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Contact sales (console)',
        ['Contact name: Ada Lovelace', 'Company: AE', 'How can we help: Hi'].join('\n\n'),
      );
    });

    it('accepts a body with no company', async () => {
      const { company: _company, ...nameAndMessage } = body;

      await expect(submitContactSales(buildFormEvent(nameAndMessage))).resolves.toMatchObject(
        RECEIVED,
      );
    });

    it('answers 502 and emails no one when Attio refuses the list entry', async () => {
      attio.createListEntry.mockRejectedValue(new Error('any Attio failure'));

      await expect(submitContactSales(buildFormEvent(body))).resolves.toMatchObject({
        statusCode: 502,
        body: JSON.stringify({ message: "We couldn't send your message. Try again in a minute." }),
      });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it('writes nothing to Attio on a stage without it, and still answers received', async () => {
      process.env.FILONE_STAGE = 'any-dev-stage';

      await expect(submitContactSales(buildFormEvent(body))).resolves.toMatchObject(RECEIVED);
      expect(attio.assertPerson).not.toHaveBeenCalled();
    });

    it('still answers received when only the note fails, since the entry is saved', async () => {
      attio.addPersonNote.mockRejectedValue(new Error('any Attio failure'));

      await expect(submitContactSales(buildFormEvent(body))).resolves.toMatchObject(RECEIVED);
    });
  });

  describe("the team's email", () => {
    const body = { categories: ['PRODUCT_ISSUE'], message: 'Broken' };

    it('carries the answers, with replies going to the signed-in person', async () => {
      await submitSupportRequest(buildFormEvent(body, { name: 'Ada Lovelace' }));

      expect(sendMail).toHaveBeenCalledWith(
        {
          to: 'support@filone.com',
          subject: 'Support request (console) from Ada Lovelace',
          text: [
            'Reply to this email to answer Ada Lovelace (login@example.com). The submission is saved in Attio.',
            'Signed in as: login@example.com',
            'Fil One organization: Analytical Engines',
            'Fil One organization ID: org-1',
            'Categories: Product issue',
            'Description: Broken',
          ].join('\n\n'),
          fromName: 'Fil One forms',
          replyTo: 'login@example.com',
        },
        expect.anything(),
      );
    });

    it('sends replies to the address typed on the Support page, and still names the login', async () => {
      await submitSupportRequest(buildFormEvent({ ...body, email: 'typed@example.com' }));

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          replyTo: 'typed@example.com',
          text: expect.stringContaining('Signed in as: login@example.com'),
        }),
        expect.anything(),
      );
    });

    it('names the person by their address when the login has no name', async () => {
      await submitContactSales(buildFormEvent({ name: 'any-contact' }, { name: undefined }));

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: 'Contact sales (console) from login@example.com' }),
        expect.anything(),
      );
    });

    it('keeps a name with a line break on one line', async () => {
      await submitSupportRequest(buildFormEvent(body, { name: 'Ada\r\nany-line' }));

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: 'Support request (console) from Ada any-line',
          text: expect.stringMatching(/^Reply to this email to answer Ada any-line \(/),
        }),
        expect.anything(),
      );
    });

    it('says it is a test when it comes from staging', async () => {
      process.env.FILONE_STAGE = Stage.Staging;

      await submitSupportRequest(buildFormEvent(body, { name: 'Ada Lovelace' }));

      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: '[Staging test] Support request (console) from Ada Lovelace',
        }),
        expect.anything(),
      );
    });

    it('is still sent when the Attio note fails', async () => {
      attio.addPersonNote.mockRejectedValue(new Error('any Attio failure'));

      await submitSupportRequest(buildFormEvent(body));

      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('does not fail the request when it is refused, since the entry is saved', async () => {
      sendMail.mockResolvedValue({ sent: false, reason: 'request_failed' });

      await expect(submitSupportRequest(buildFormEvent(body))).resolves.toMatchObject(RECEIVED);
    });

    it('is not sent on a stage without Attio', async () => {
      process.env.FILONE_STAGE = 'any-dev-stage';

      await submitSupportRequest(buildFormEvent(body));

      expect(sendMail).not.toHaveBeenCalled();
    });
  });

  describe('support request', () => {
    const body = { categories: ['PRODUCT_ISSUE'], message: 'Broken' };

    it("saves the login's address, not a typed one, as the person", async () => {
      await submitSupportRequest(
        buildFormEvent({ ...body, email: 'other@example.com' }, { name: 'Ada Lovelace' }),
      );

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: 'Ada Lovelace',
        attributes: {},
      });
    });

    it('puts the organization ahead of the typed description in the note', async () => {
      await submitSupportRequest(buildFormEvent(body));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Support request (console)',
        [
          'Fil One organization: Analytical Engines',
          'Fil One organization ID: org-1',
          'Categories: Product issue',
          'Description: Broken',
        ].join('\n\n'),
      );
    });

    it("names the session's org on the support list entry", async () => {
      await expect(submitSupportRequest(buildFormEvent(body))).resolves.toMatchObject(RECEIVED);

      expect(attio.createListEntry).toHaveBeenCalledWith('support', 'any-record', {
        categories: ['Product issue'],
        description: 'Broken',
        source: 'Console',
        language: 'English',
        organization_name: 'Analytical Engines',
        organization_id: 'org-1',
      });
    });

    it('names no organization when the sender is not a member of it', async () => {
      await submitSupportRequest(buildFormEvent(body, NOT_A_MEMBER));

      expect(resolveOrgName).not.toHaveBeenCalled();
      expect(attio.createListEntry).toHaveBeenCalledWith('support', 'any-record', {
        categories: ['Product issue'],
        description: 'Broken',
        source: 'Console',
        language: 'English',
        organization_name: undefined,
        organization_id: undefined,
      });
      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Support request (console)',
        ['Categories: Product issue', 'Description: Broken'].join('\n\n'),
      );
    });

    it('keeps a typed address in the note, after the organization', async () => {
      await submitSupportRequest(buildFormEvent({ ...body, email: 'typed@example.com' }));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Support request (console)',
        [
          'Fil One organization: Analytical Engines',
          'Fil One organization ID: org-1',
          'Contact email: typed@example.com',
          'Categories: Product issue',
          'Description: Broken',
        ].join('\n\n'),
      );
    });

    it('leaves the name out when the login only has its address as one', async () => {
      await submitSupportRequest(buildFormEvent(body, { name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith(expect.objectContaining({ name: '' }));
    });
  });
});
