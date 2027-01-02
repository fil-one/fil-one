import { describe, expect, it, vi } from 'vitest';
import {
  FthNotFoundError,
  type FthAccessKeyWithSecret,
  type FthClientRecord,
} from '@filone/backend/src/lib/fth/fth-management-client.ts';
import { assertTenantEnabled, verifyNewKey, type NewKeyVerification } from './fth-new-key.ts';

describe('assertTenantEnabled', () => {
  it('rejects a disabled tenant', async () => {
    await expect(
      assertTenantEnabled(buildClientLookup({ status: 'disabled' }), 'any-tenant'),
    ).rejects.toThrow(/tenant is disabled at FTH/);
  });

  it.each(['active', 'write-locked'])('accepts a tenant with status %s', async (status) => {
    await expect(
      assertTenantEnabled(buildClientLookup({ status }), 'any-tenant'),
    ).resolves.toBeUndefined();
  });
});

describe('verifyNewKey', () => {
  it('keeps a key that FTH has and S3 accepts', async () => {
    const verification = buildVerification();

    await verifyNewKey(verification);

    expect(verification.fth.deleteAccessKey).not.toHaveBeenCalled();
  });

  it.each([
    ['S3 refuses it', { verifyS3Access: rejectWith('Access Denied') }],
    ['the S3 gateway is down', { verifyS3Access: rejectWith('connect ECONNREFUSED') }],
    ['FTH returns it without a secret', { secretAccessKey: '' }],
    ['FTH fails to look it up', { getAccessKey: rejectWith('FTH is unavailable') }],
  ])('deletes the new key when %s', async (_condition, overrides) => {
    const verification = buildVerification(overrides);

    await verifyNewKey(verification).catch(() => {});

    expect(vi.mocked(verification.fth.deleteAccessKey).mock.calls).toStrictEqual([
      ['any-tenant', 'NEWKEY'],
    ]);
  });

  it('reports the verification error and the deletion', async () => {
    await expect(
      verifyNewKey(buildVerification({ verifyS3Access: rejectWith('Access Denied.') })),
    ).rejects.toThrow('Access Denied. Deleted the new key NEWKEY.');
  });

  it('reports the verification error and the leftover key when the deletion fails', async () => {
    await expect(
      verifyNewKey(
        buildVerification({
          verifyS3Access: rejectWith('Access Denied.'),
          deleteAccessKey: rejectWith('FTH is unavailable'),
        }),
      ),
    ).rejects.toThrow(
      'Access Denied. Could not delete the new key NEWKEY — FTH is unavailable. Delete it by hand.',
    );
  });

  it('reports only the verification error when FTH has no key to delete', async () => {
    await expect(
      verifyNewKey(
        buildVerification({
          getAccessKey: rejectWithNotFound,
          deleteAccessKey: rejectWithNotFound,
        }),
      ),
    ).rejects.toThrow(/then 404s on it.*before retrying this tenant\.$/);
  });
});

function buildClientLookup(record: Pick<FthClientRecord, 'status'>) {
  return {
    getClient: async () => ({
      id: 'any-tenant',
      externalId: 'any-org',
      displayName: 'Any Org',
      createdAt: '2026-01-01T00:00:00Z',
      ...record,
    }),
  };
}

interface VerificationOverrides {
  secretAccessKey?: string;
  getAccessKey?: () => Promise<never>;
  deleteAccessKey?: () => Promise<never>;
  verifyS3Access?: () => Promise<never>;
}

/** A verification that succeeds unless a step is overridden. */
function buildVerification(overrides: VerificationOverrides = {}): NewKeyVerification {
  const created: FthAccessKeyWithSecret = {
    accessKeyId: 'NEWKEY',
    secretAccessKey: overrides.secretAccessKey ?? 'any-secret',
    name: 'any-key-name',
    permissions: [],
    buckets: [],
    createdAt: '2026-01-01T00:00:00Z',
  };
  return {
    fth: {
      getAccessKey: overrides.getAccessKey ?? (async () => created),
      deleteAccessKey: vi.fn(overrides.deleteAccessKey ?? (async () => {})),
    },
    tenantId: 'any-tenant',
    keyName: created.name,
    created,
    verifyS3Access: overrides.verifyS3Access ?? (async () => {}),
  };
}

function rejectWith(message: string): () => Promise<never> {
  return async () => {
    throw new Error(message);
  };
}

async function rejectWithNotFound(): Promise<never> {
  throw new FthNotFoundError('no such key', undefined);
}
