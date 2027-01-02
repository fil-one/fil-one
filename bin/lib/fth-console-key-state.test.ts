import { describe, expect, it, vi } from 'vitest';

import {
  classifyS3Error,
  findPruneBlocker,
  planRepair,
  planRotate,
  probeKey,
  verifyOrDeleteKey,
  type ConsoleKeyState,
  type KeyProbe,
} from './fth-console-key-state.ts';

const MULTIPART_PERMISSIONS = [
  's3:ListBucketMultipartUploads',
  's3:AbortMultipartUpload',
  's3:ListMultipartUploadParts',
];

const WORKS: KeyProbe = { kind: 'works' };
const UNKNOWN_KEY: KeyProbe = { kind: 'unknown-key', reason: 'InvalidAccessKeyId' };
const REFUSED: KeyProbe = { kind: 'refused', reason: 'AccessDenied' };
const INCONCLUSIVE: KeyProbe = { kind: 'inconclusive', reason: 'TLS alert' };

const KEEP_REJECTED = { replaceRejected: false };
const REPLACE_REJECTED = { replaceRejected: true };

function buildRecord(permissions = MULTIPART_PERMISSIONS) {
  return {
    accessKeyId: 'any-key-id',
    name: 'any-key-name',
    permissions,
    buckets: [],
    createdAt: '2026-01-01T00:00:00Z',
  };
}

/** A rotated, listed and working key on an active tenant, unless overridden. */
function buildState(overrides: Partial<ConsoleKeyState> = {}): ConsoleKeyState {
  return {
    accessKeyId: 'any-key-id',
    record: buildRecord(),
    isListed: true,
    isTenantDisabled: false,
    probe: WORKS,
    ...overrides,
  };
}

const DELETED_AT_FTH = { record: undefined, isListed: false };

function buildS3Error(name: string): Error {
  return Object.assign(new Error('any message'), { name });
}

describe('classifyS3Error', () => {
  it.each([
    ['InvalidAccessKeyId', 'unknown-key'],
    ['AccessDenied', 'refused'],
    ['SignatureDoesNotMatch', 'refused'],
    ['SlowDown', 'inconclusive'],
    ['InternalError', 'inconclusive'],
    ['TimeoutError', 'inconclusive'],
  ])('reads %s as %s', (name, kind) => {
    expect(classifyS3Error(buildS3Error(name))).toStrictEqual({
      kind,
      reason: `${name}: any message`,
    });
  });

  it('reads a failed TLS handshake as inconclusive', () => {
    const error = Object.assign(new Error('write EPROTO tlsv1 alert internal error'), {
      code: 'EPROTO',
    });

    expect(classifyS3Error(error)).toStrictEqual({
      kind: 'inconclusive',
      reason: 'write EPROTO tlsv1 alert internal error',
    });
  });
});

describe('probeKey', () => {
  it('reports a working key when a retry succeeds', async () => {
    const listBuckets = vi
      .fn()
      .mockRejectedValueOnce(buildS3Error('InvalidAccessKeyId'))
      .mockResolvedValueOnce({});

    await expect(probeKey(listBuckets, { attempts: 2, wait: async () => {} })).resolves.toEqual({
      kind: 'works',
    });
  });

  it('reports the last error once the attempts run out', async () => {
    const listBuckets = vi
      .fn()
      .mockRejectedValueOnce(buildS3Error('SlowDown'))
      .mockRejectedValueOnce(buildS3Error('AccessDenied'));

    await expect(probeKey(listBuckets, { attempts: 2, wait: async () => {} })).resolves.toEqual({
      kind: 'refused',
      reason: 'AccessDenied: any message',
    });
  });
});

describe('planRepair', () => {
  it.each<[string, Partial<ConsoleKeyState>]>([
    ['S3 does not know, though FTH lists it', { probe: UNKNOWN_KEY }],
    ['S3 does not know and FTH does not have', { ...DELETED_AT_FTH, probe: UNKNOWN_KEY }],
    ['S3 refuses and FTH does not have', { ...DELETED_AT_FTH, probe: REFUSED }],
  ])('replaces a key that %s', (_, overrides) => {
    expect(planRepair(buildState(overrides), KEEP_REJECTED)).toMatchObject({ action: 'replace' });
  });

  it('reports a key S3 refuses while FTH still has it', () => {
    expect(planRepair(buildState({ probe: REFUSED }), KEEP_REJECTED)).toMatchObject({
      action: 'fail',
      reason: expect.stringContaining('--replace-rejected'),
    });
  });

  it('replaces a key S3 refuses while FTH still has it when --replace-rejected is given', () => {
    expect(planRepair(buildState({ probe: REFUSED }), REPLACE_REJECTED)).toMatchObject({
      action: 'replace',
    });
  });

  it.each<[string, Partial<ConsoleKeyState>]>([
    ['FTH lists', {}],
    ['FTH does not have', DELETED_AT_FTH],
  ])('changes nothing when S3 gives no verdict on a key %s', (_, overrides) => {
    expect(
      planRepair(buildState({ ...overrides, probe: INCONCLUSIVE }), REPLACE_REJECTED),
    ).toMatchObject({ action: 'fail', reason: expect.stringContaining('TLS alert') });
  });

  it.each<[string, Partial<ConsoleKeyState>]>([
    ['FTH lists', {}],
    ['FTH does not have', DELETED_AT_FTH],
  ])('keeps a working key %s', (_, overrides) => {
    expect(planRepair(buildState(overrides), REPLACE_REJECTED)).toMatchObject({ action: 'skip' });
  });

  it('skips a disabled tenant, whose key S3 may refuse for that reason', () => {
    expect(
      planRepair(buildState({ isTenantDisabled: true, probe: REFUSED }), REPLACE_REJECTED),
    ).toMatchObject({ action: 'skip', reason: expect.stringContaining('disabled') });
  });
});

describe('planRotate', () => {
  it('rotates a tenant with no key in SSM', () => {
    expect(planRotate(undefined)).toMatchObject({ action: 'rotate' });
  });

  it('rotates a key that lacks a multipart action', () => {
    const record = buildRecord(MULTIPART_PERMISSIONS.slice(1));

    expect(planRotate(buildState({ record }))).toMatchObject({ action: 'rotate' });
  });

  it('skips a working key that carries the multipart actions', () => {
    expect(planRotate(buildState())).toMatchObject({ action: 'skip' });
  });

  it.each([UNKNOWN_KEY, REFUSED])(
    'points to repair for a rotated key whose S3 check says $kind',
    (probe) => {
      expect(planRotate(buildState({ probe }))).toMatchObject({
        action: 'fail',
        reason: expect.stringContaining('`repair`'),
      });
    },
  );

  it('creates no key while S3 gives no verdict', () => {
    const state = buildState({ record: buildRecord([]), probe: INCONCLUSIVE });

    expect(planRotate(state)).toMatchObject({
      action: 'fail',
      reason: expect.stringContaining('TLS alert'),
    });
  });

  it('creates no key for a disabled tenant, where it could not be verified', () => {
    const state = buildState({ record: buildRecord([]), isTenantDisabled: true });

    expect(planRotate(state)).toMatchObject({
      action: 'fail',
      reason: expect.stringContaining('disabled'),
    });
  });
});

describe('findPruneBlocker', () => {
  it('lets a listed, working key with the multipart actions take over', () => {
    expect(findPruneBlocker(buildState())).toBeUndefined();
  });

  it.each<[string, Partial<ConsoleKeyState>, string]>([
    ['S3 does not know the replacement', { probe: UNKNOWN_KEY }, 'S3 rejects'],
    ['S3 refuses the replacement', { probe: REFUSED }, 'S3 rejects'],
    ['S3 gives no verdict', { probe: INCONCLUSIVE }, 'could not test'],
    ['the tenant is disabled', { isTenantDisabled: true }, 'disabled'],
    ['FTH does not have the replacement', DELETED_AT_FTH, 'does not list'],
    ['FTH leaves the replacement out of the listing', { isListed: false }, 'does not list'],
    ['the replacement lacks the actions', { record: buildRecord([]) }, 'lacks the multipart'],
  ])('keeps the v1 key when %s', (_, overrides, reason) => {
    expect(findPruneBlocker(buildState(overrides))).toContain(reason);
  });
});

describe('verifyOrDeleteKey', () => {
  it('keeps a key that passes verification', async () => {
    const deleteKey = vi.fn();

    await verifyOrDeleteKey('any-key-id', { verify: async () => {}, deleteKey });

    expect(deleteKey).not.toHaveBeenCalled();
  });

  it('deletes a key that fails verification and throws the verification error', async () => {
    const deleteKey = vi.fn().mockResolvedValue(undefined);
    const verify = vi.fn().mockRejectedValue(new Error('cannot sign.'));

    await expect(verifyOrDeleteKey('any-key-id', { verify, deleteKey })).rejects.toThrow(
      'cannot sign. Deleted the new key any-key-id.',
    );
    expect(deleteKey).toHaveBeenCalledOnce();
  });

  it('names the key left behind when the delete fails too', async () => {
    const deleteKey = vi.fn().mockRejectedValue(new Error('FTH is down'));
    const verify = vi.fn().mockRejectedValue(new Error('cannot sign.'));

    await expect(verifyOrDeleteKey('any-key-id', { verify, deleteKey })).rejects.toThrow(
      'cannot sign. The new key any-key-id could not be deleted — FTH is down.',
    );
  });
});
