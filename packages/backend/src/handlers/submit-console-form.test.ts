import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { NO_MEMBERSHIP, buildEvent } from '../test/lambda-test-utilities.ts';

const attio = vi.hoisted(() => ({
  assertPerson: vi.fn<() => Promise<string>>(),
  createListEntry: vi.fn<() => Promise<void>>(),
  addPersonNote: vi.fn<() => Promise<void>>(),
}));
const resolveOrgName = vi.hoisted(() => vi.fn<() => Promise<string>>());

vi.mock('../lib/attio-client.ts', async (importOriginal) => ({
  isAttioEnabled: (await importOriginal<typeof import('../lib/attio-client.ts')>()).isAttioEnabled,
  ...attio,
}));
vi.mock('../lib/org-profile.ts', () => ({ resolveOrgName }));

import { baseHandler } from './submit-console-form.ts';

const ORIGINAL_ENV = { ...process.env };
const RECEIVED = { statusCode: 200, body: JSON.stringify({ status: 'received' }) };

function event(
  body: unknown,
  user: { email?: string; name?: string; orgId?: string; membership?: typeof NO_MEMBERSHIP } = {},
) {
  return buildEvent({
    method: 'POST',
    body: JSON.stringify(body),
    userInfo: { userId: 'any-user', orgId: 'org-1', email: 'login@example.com', ...user },
  }) as AuthenticatedEvent;
}

const submitTo = (form: string) => (submission: AuthenticatedEvent) =>
  baseHandler({ ...submission, pathParameters: { form } });
const contactSales = submitTo('contact-sales');
const supportRequest = submitTo('support');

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
    resolveOrgName.mockResolvedValue('Analytical Engines');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it.each(['any-unknown-form', 'constructor'])(
    'answers 404 and writes nothing for a form that does not exist: %s',
    async (form) => {
      await expect(submitTo(form)(event({}))).resolves.toMatchObject({
        statusCode: 404,
        body: JSON.stringify({ message: 'Unknown form.' }),
      });
      expect(attio.assertPerson).not.toHaveBeenCalled();
    },
  );

  describe('contact sales', () => {
    const body = { name: 'Ada Lovelace', company: 'AE', email: 'ada@example.com', message: 'Hi' };

    it('saves the signed-in person on the contact sales list, marked as console', async () => {
      await expect(contactSales(event(body, { name: 'Any Login' }))).resolves.toMatchObject(
        RECEIVED,
      );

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

    it('keeps the typed contact in the note, for sales to reply to', async () => {
      await contactSales(event(body, { name: 'Any Login' }));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Contact sales (console)',
        [
          'Fil One organization ID: org-1',
          'Contact name: Ada Lovelace',
          'Contact email: ada@example.com',
          'Company: AE',
          'How can we help: Hi',
        ].join('\n\n'),
      );
    });

    it("leaves the name out, rather than taking the contact's, when the login has an address but no name", async () => {
      await contactSales(event(body, { name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: '',
        attributes: {},
      });
    });

    it('leaves the organization out of the note when the sender is not a member of it', async () => {
      await contactSales(event(body, { name: 'Any Login', ...NOT_A_MEMBER }));

      expect(attio.addPersonNote).toHaveBeenCalledWith(
        'any-record',
        'Contact sales (console)',
        [
          'Contact name: Ada Lovelace',
          'Contact email: ada@example.com',
          'Company: AE',
          'How can we help: Hi',
        ].join('\n\n'),
      );
    });

    it('uses the typed address and name when the login has neither', async () => {
      await contactSales(event(body, { email: undefined, name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'ada@example.com', name: 'Ada Lovelace' }),
      );
    });

    it('accepts a body with no company and no address, as the dialog sends for most logins', async () => {
      const { company: _company, email: _email, ...nameAndMessage } = body;

      await expect(contactSales(event(nameAndMessage))).resolves.toMatchObject(RECEIVED);
    });

    it('refuses a request with no address at all', async () => {
      const { email: _email, ...noAddress } = body;

      await expect(contactSales(event(noAddress, { email: undefined }))).resolves.toMatchObject({
        statusCode: 400,
        body: JSON.stringify({ message: 'Enter an email address.' }),
      });
    });

    it('answers 502 when Attio refuses the list entry', async () => {
      attio.createListEntry.mockRejectedValue(new Error('any Attio failure'));

      await expect(contactSales(event(body))).resolves.toMatchObject({
        statusCode: 502,
        body: JSON.stringify({ message: "We couldn't send your message. Try again in a minute." }),
      });
    });

    it('writes nothing to Attio on a stage without it, and still answers received', async () => {
      process.env.FILONE_STAGE = 'any-dev-stage';

      await expect(contactSales(event(body))).resolves.toMatchObject(RECEIVED);
      expect(attio.assertPerson).not.toHaveBeenCalled();
    });

    it('still answers received when only the note fails, since the entry is saved', async () => {
      attio.addPersonNote.mockRejectedValue(new Error('any Attio failure'));

      await expect(contactSales(event(body))).resolves.toMatchObject(RECEIVED);
    });
  });

  describe('support request', () => {
    const body = { categories: ['PRODUCT_ISSUE'], message: 'Broken' };

    it("saves the login's address, not a typed one, as the person", async () => {
      await supportRequest(
        event({ ...body, email: 'other@example.com' }, { name: 'Ada Lovelace' }),
      );

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: 'Ada Lovelace',
        attributes: {},
      });
    });

    it('puts the organization ahead of the typed description in the note', async () => {
      await supportRequest(event(body));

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
      await expect(supportRequest(event(body))).resolves.toMatchObject(RECEIVED);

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
      await supportRequest(event(body, NOT_A_MEMBER));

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

    it('uses the typed address when the login has none', async () => {
      await supportRequest(event({ ...body, email: 'typed@example.com' }, { email: undefined }));

      expect(attio.assertPerson).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'typed@example.com' }),
      );
    });

    it('refuses a request with no address at all', async () => {
      await expect(supportRequest(event(body, { email: undefined }))).resolves.toMatchObject({
        statusCode: 400,
        body: JSON.stringify({ message: 'Enter an email address.' }),
      });
    });

    it('leaves the name out when the login only has its address as one', async () => {
      await supportRequest(event(body, { name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith(expect.objectContaining({ name: '' }));
    });
  });
});
