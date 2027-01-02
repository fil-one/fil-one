// Guards around the FTH console keys that ../fth-console-key.ts creates.

import {
  FthNotFoundError,
  type FthAccessKeyWithSecret,
  type FthManagementClient,
} from '@filone/backend/src/lib/fth/fth-management-client.ts';

/**
 * Throws when FTH has the tenant disabled. S3 refuses every key of a disabled
 * tenant, so a new key could not be verified.
 */
export async function assertTenantEnabled(
  fth: Pick<FthManagementClient, 'getClient'>,
  tenantId: string,
): Promise<void> {
  const { status } = await fth.getClient(tenantId);
  if (status === 'disabled') {
    throw new Error(
      'the tenant is disabled at FTH, so a new key could not be verified. No key was created; ' +
        'run this command again for the tenant once it is active.',
    );
  }
}

export interface NewKeyVerification {
  fth: Pick<FthManagementClient, 'getAccessKey' | 'deleteAccessKey'>;
  tenantId: string;
  keyName: string;
  created: FthAccessKeyWithSecret;
  /** Rejects when the S3 gateway does not accept the new credentials. */
  verifyS3Access: () => Promise<void>;
}

/**
 * Throws unless the key FTH says it created is real and can sign. A create that
 * reports success and persists nothing is the production failure of
 * 2026-09-01, and a 201 is not evidence on its own: the id has to answer a GET
 * and the credentials have to sign an S3 request before the console is pointed
 * at them.
 *
 * A key that fails is deleted. Its secret is lost when the command exits, so
 * keeping it would only use up the tenant's key limit.
 */
export async function verifyNewKey(verification: NewKeyVerification): Promise<void> {
  const { fth, tenantId, created } = verification;
  if (!created.accessKeyId) {
    throw new Error('FTH returned no id for the new key; SSM was not written.');
  }
  try {
    await checkNewKey(verification);
  } catch (err) {
    const cleanup = await deleteUnusedKey(fth, tenantId, created.accessKeyId);
    throw new Error([formatError(err), cleanup].filter(Boolean).join(' '), { cause: err });
  }
}

async function checkNewKey(verification: NewKeyVerification): Promise<void> {
  const { fth, tenantId, keyName, created, verifyS3Access } = verification;
  if (!created.secretAccessKey) {
    throw new Error(
      `FTH returned no secret for ${keyName} (${created.accessKeyId}). SSM was not written.`,
    );
  }
  if (!(await accessKeyExists(fth, tenantId, created.accessKeyId))) {
    throw new Error(
      `FTH created ${keyName} (${created.accessKeyId}) and then 404s on it. SSM was not written; ` +
        'the tenant keeps signing with the key it has. Report the id to FTH before retrying ' +
        'this tenant.',
    );
  }
  await verifyS3Access();
}

/** Returns what to tell the operator; undefined when FTH has no such key. */
async function deleteUnusedKey(
  fth: Pick<FthManagementClient, 'deleteAccessKey'>,
  tenantId: string,
  accessKeyId: string,
): Promise<string | undefined> {
  try {
    await fth.deleteAccessKey(tenantId, accessKeyId);
    return `Deleted the new key ${accessKeyId}.`;
  } catch (err) {
    if (err instanceof FthNotFoundError) return undefined;
    return `Could not delete the new key ${accessKeyId} — ${formatError(err)}. Delete it by hand.`;
  }
}

/** False only on a 404. Every other failure throws. */
export async function accessKeyExists(
  fth: Pick<FthManagementClient, 'getAccessKey'>,
  tenantId: string,
  accessKeyId: string,
): Promise<boolean> {
  try {
    await fth.getAccessKey(tenantId, accessKeyId);
    return true;
  } catch (err) {
    if (err instanceof FthNotFoundError) return false;
    throw err;
  }
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
