import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stage } from '@filone/shared';
import type { AuthenticatedEvent } from '../lib/user-context.ts';
import { buildEvent } from '../test/lambda-test-utilities.ts';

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

import { baseHandler as contactSales } from './submit-console-contact-sales.ts';
import { baseHandler as supportRequest } from './submit-console-support-request.ts';

const ORIGINAL_ENV = { ...process.env };
const RECEIVED = { statusCode: 200, body: JSON.stringify({ status: 'received' }) };

function event(body: unknown, user: { email?: string; name?: string } = {}) {
  return buildEvent({
    method: 'POST',
    body: JSON.stringify(body),
    userInfo: { userId: 'any-user', orgId: 'org-1', email: 'login@example.com', ...user },
  }) as AuthenticatedEvent;
}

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

  describe('contact sales', () => {
    const body = { name: 'Ada Lovelace', company: 'AE', email: 'ada@example.com', message: 'Hi' };

    it('saves the typed name and address on the contact sales list, marked as console', async () => {
      await expect(contactSales(event(body))).resolves.toMatchObject(RECEIVED);

      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'ada@example.com',
        name: 'Ada Lovelace',
        attributes: {},
      });
      expect(attio.createListEntry).toHaveBeenCalledWith('contact_sales', 'any-record', {
        message: 'Hi',
        source: 'Console',
        language: 'English',
      });
    });

    it('refuses a body without a company', async () => {
      await expect(contactSales(event({ ...body, company: '' }))).resolves.toMatchObject({
        statusCode: 400,
      });
      expect(attio.assertPerson).not.toHaveBeenCalled();
    });

    it('answers 502 when Attio fails', async () => {
      attio.createListEntry.mockRejectedValue(new Error('attio down'));

      await expect(contactSales(event(body))).resolves.toMatchObject({ statusCode: 502 });
    });
  });

  describe('support request', () => {
    const body = { categories: ['PRODUCT_ISSUE'], message: 'Broken' };

    it("names the session's org and uses the login's address", async () => {
      await expect(
        supportRequest(event({ ...body, email: 'other@example.com' }, { name: 'Ada Lovelace' })),
      ).resolves.toMatchObject(RECEIVED);

      expect(resolveOrgName).toHaveBeenCalledWith('org-1');
      expect(attio.assertPerson).toHaveBeenCalledWith({
        email: 'login@example.com',
        name: 'Ada Lovelace',
        attributes: {},
      });
      expect(attio.createListEntry).toHaveBeenCalledWith('support', 'any-record', {
        categories: ['Product issue'],
        description: 'Broken',
        source: 'Console',
        language: 'English',
        organization_name: 'Analytical Engines',
        organization_id: 'org-1',
      });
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
      });
    });

    it('leaves the name out when the login only has its address as one', async () => {
      await supportRequest(event(body, { name: 'login@example.com' }));

      expect(attio.assertPerson).toHaveBeenCalledWith(expect.objectContaining({ name: '' }));
    });
  });
});
