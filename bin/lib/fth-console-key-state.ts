// Deciding what ../fth-console-key.ts does with a tenant's FTH console key.
//
// FTH listing a key is not proof that the key works: a revoked key can keep its
// record. The commands therefore sign an S3 request with the credentials the
// console uses, and decide from that result plus what FTH has on record.

import type { FthAccessKey } from '@filone/backend/src/lib/fth/fth-management-client.ts';

// The three actions a console key needs before the old key can go.
const MULTIPART_ACTIONS = [
  's3:ListBucketMultipartUploads',
  's3:AbortMultipartUpload',
  's3:ListMultipartUploadParts',
];

/** S3 accepted a request signed with the key. */
export interface WorkingKeyProbe {
  kind: 'works';
}

/** S3 answered that it does not know the key. */
export interface UnknownKeyProbe {
  kind: 'unknown-key';
  reason: string;
}

/**
 * S3 refused the request. The key may be unknown, revoked, or valid and not
 * allowed: FTH answers AccessDenied for a key that does not exist.
 */
export interface RefusedKeyProbe {
  kind: 'refused';
  reason: string;
}

/** No verdict on the key: TLS, network, throttling or a server error. */
export interface InconclusiveProbe {
  kind: 'inconclusive';
  reason: string;
}

export type KeyProbe = WorkingKeyProbe | UnknownKeyProbe | RefusedKeyProbe | InconclusiveProbe;

/** What a command knows about the key SSM points at. */
export interface ConsoleKeyState {
  accessKeyId: string;
  /** FTH's record of the key; undefined when FTH answers a GET on the id with a 404. */
  record: FthAccessKey | undefined;
  /** Whether the tenant's key listing includes the key. */
  isListed: boolean;
  isTenantDisabled: boolean;
  probe: KeyProbe;
}

/** `skip` leaves the tenant alone; `fail` also makes the command exit non-zero. */
export interface KeyPlan<Action extends string> {
  action: Action | 'skip' | 'fail';
  reason: string;
}

/** Sort an S3 error by what it says about the key that signed the request. */
export function classifyS3Error(err: unknown): KeyProbe {
  const reason = describeError(err);
  switch (err instanceof Error ? err.name : undefined) {
    case 'InvalidAccessKeyId':
      return { kind: 'unknown-key', reason };
    case 'AccessDenied':
    case 'SignatureDoesNotMatch':
      return { kind: 'refused', reason };
    default:
      return { kind: 'inconclusive', reason };
  }
}

/**
 * Sign S3 requests until one succeeds or the attempts run out, and report the
 * last result. Retrying keeps a passing fault, or a new key the gateway has not
 * seen yet, from being read as a dead key.
 */
export async function probeKey(
  listBuckets: () => Promise<unknown>,
  { attempts, wait }: { attempts: number; wait: () => Promise<unknown> },
): Promise<KeyProbe> {
  for (let attempt = 1; ; attempt++) {
    try {
      await listBuckets();
      return { kind: 'works' };
    } catch (err) {
      if (attempt >= attempts) return classifyS3Error(err);
      await wait();
    }
  }
}

/** Whether `repair` mints a replacement for the key SSM points at. */
export function planRepair(
  state: ConsoleKeyState,
  { replaceRejected }: { replaceRejected: boolean },
): KeyPlan<'replace'> {
  const { accessKeyId, record, isListed, probe } = state;

  // S3 may refuse every key of a disabled tenant, so a refusal says nothing
  // about this one, and a replacement could not be verified.
  if (state.isTenantDisabled) {
    return { action: 'skip', reason: 'the tenant is disabled at FTH, so its key cannot be tested' };
  }

  switch (probe.kind) {
    case 'works':
      return { action: 'skip', reason: describeWorkingKey(accessKeyId, record, isListed) };
    case 'inconclusive':
      // A replacement has to pass the same S3 check, so it would fail as well.
      return {
        action: 'fail',
        reason: `could not test ${accessKeyId} against S3 — ${probe.reason}. Nothing was changed.`,
      };
    case 'unknown-key':
      return { action: 'replace', reason: `S3 does not know ${accessKeyId}` };
    case 'refused':
      if (!record) {
        return { action: 'replace', reason: `FTH has no key ${accessKeyId}, and S3 refuses it` };
      }
      if (replaceRejected) {
        return { action: 'replace', reason: `S3 refuses ${accessKeyId} — ${probe.reason}` };
      }
      return {
        action: 'fail',
        reason:
          `FTH has ${accessKeyId}, but S3 refuses it — ${probe.reason}. If the key was revoked, ` +
          'run `repair` with --replace-rejected. Nothing was changed.',
      };
  }
}

/**
 * Whether `rotate` creates a v2 key. `state` is undefined when SSM holds no
 * key for the tenant.
 */
export function planRotate(state: ConsoleKeyState | undefined): KeyPlan<'rotate'> {
  if (!state) return { action: 'rotate', reason: 'SSM holds no console key' };

  const { accessKeyId, record, isListed, isTenantDisabled, probe } = state;
  const isRotated = isListed && record !== undefined && hasMultipartActions(record);

  if (isTenantDisabled) {
    return isRotated
      ? { action: 'skip', reason: 'already on a key with the multipart actions' }
      : {
          action: 'fail',
          reason: 'the tenant is disabled at FTH, so a new key could not be verified.',
        };
  }
  if (probe.kind === 'inconclusive') {
    return {
      action: 'fail',
      reason: `could not test ${accessKeyId} against S3 — ${probe.reason}. Nothing was changed.`,
    };
  }
  if (!isRotated) {
    return { action: 'rotate', reason: `${accessKeyId} is not a key with the multipart actions` };
  }
  if (probe.kind === 'works') {
    return { action: 'skip', reason: 'already on a key with the multipart actions' };
  }
  return {
    action: 'fail',
    reason:
      `${accessKeyId} carries the multipart actions, but S3 rejects it — ${probe.reason}. ` +
      'Run `repair` for this tenant.',
  };
}

/**
 * Why `prune` must not delete the v1 key, or undefined when the key SSM points
 * at can take over. v1 may be the only credential that still works, so the
 * replacement has to be listed, carry the actions and sign an S3 request.
 */
export function findPruneBlocker(state: ConsoleKeyState): string | undefined {
  const { accessKeyId, record, isListed, isTenantDisabled, probe } = state;
  if (!record || !isListed) {
    return `SSM points at ${accessKeyId}, which FTH does not list for this tenant. Run \`repair\` for this tenant first.`;
  }
  if (!hasMultipartActions(record)) {
    return `SSM points at ${record.name} (${accessKeyId}), which lacks the multipart actions. Run \`rotate\` for this tenant first.`;
  }
  if (isTenantDisabled) {
    return `the tenant is disabled at FTH, so ${accessKeyId} cannot be tested against S3.`;
  }
  if (probe.kind === 'inconclusive') {
    return `could not test ${accessKeyId} against S3 — ${probe.reason}.`;
  }
  if (probe.kind !== 'works') {
    return `SSM points at ${accessKeyId}, which S3 rejects — ${probe.reason}. Run \`repair\` for this tenant first.`;
  }
  return undefined;
}

/**
 * Run `verify`, and delete the new key when it fails. Without the delete each
 * failed run would leave another unused key counting against the tenant's key
 * limit. The verification error is always the one thrown; a failed delete is
 * added to it.
 */
export async function verifyOrDeleteKey(
  accessKeyId: string,
  { verify, deleteKey }: { verify: () => Promise<void>; deleteKey: () => Promise<void> },
): Promise<void> {
  try {
    await verify();
  } catch (err) {
    let outcome = `Deleted the new key ${accessKeyId}.`;
    try {
      await deleteKey();
    } catch (deleteErr) {
      outcome = `The new key ${accessKeyId} could not be deleted — ${describeError(deleteErr)}.`;
    }
    throw new Error(`${describeError(err)} ${outcome}`, { cause: err });
  }
}

export function hasMultipartActions(key: FthAccessKey): boolean {
  return MULTIPART_ACTIONS.every((action) => key.permissions?.includes(action));
}

function describeWorkingKey(
  accessKeyId: string,
  record: FthAccessKey | undefined,
  isListed: boolean,
): string {
  if (!record || !isListed) {
    return (
      `${accessKeyId} signs S3 requests, but FTH leaves it out of the tenant's listing. ` +
      'The console works, so nothing is repaired; `prune` will refuse this tenant'
    );
  }
  if (!hasMultipartActions(record)) {
    return `${record.name} (${accessKeyId}) works but lacks the multipart actions — run \`rotate\` for this tenant`;
  }
  return `${record.name} (${accessKeyId}) works — nothing to repair`;
}

// The SDK's message for an S3 error often repeats or omits the error code, so
// carry both. A network error hides its cause one level down.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const isNamed = err.name !== 'Error' && !err.message.includes(err.name);
  return isNamed ? `${err.name}: ${err.message}` : err.message;
}
