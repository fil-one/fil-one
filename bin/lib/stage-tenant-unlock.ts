// Sets one org's tenants active on a stage, using the same orchestrator
// settings as ../unlock-tenants.ts. A contract conversion calls this after the
// billing row is manual, so a lock from a trial or a grace period does not
// keep the customer out. Nothing here runs until the caller asks.

import { LambdaClient } from '@aws-sdk/client-lambda';
import { applyShellOverrides, readLambdaEnv, readStageSecret } from './forge-network.ts';
import { awsRegionForStage, exportStageState, findResourceName } from './stage.ts';
import {
  DELETING_ORG_TENANT_MESSAGE,
  ORCHESTRATOR_ENV_NAMES,
  orchestratorProcessEnv,
  orchestratorSecrets,
  summarizeOutcomes,
} from './tenant-unlock.ts';

/** The billing row is already written. The tenants were not all set active. */
export class ContractTenantUnlockError extends Error {}

/**
 * Set the org's provisioned tenants to `active`.
 *
 * Throws {@link ContractTenantUnlockError} when a region fails, the org has
 * no tenant, or the org is being deleted. The caller has already written the
 * billing row. The deletion read happens before any tenant is changed: a
 * deletion that wins between the billing write and this unlock does not set
 * tenants active, and a missing profile does not either.
 */
export async function setOrgTenantsActive(stage: string, orgId: string): Promise<void> {
  const resources = exportStageState(stage);
  const userInfoTable = findResourceName(
    resources,
    'aws:dynamodb/table:Table',
    '::UserInfoTableTable',
  );
  const workerFunction = findResourceName(
    resources,
    'aws:lambda/function:Function',
    '::AccountDeletionWorkerFunction',
  );
  if (!userInfoTable || !workerFunction) {
    throw new ContractTenantUnlockError(
      `The exported state for stage "${stage}" has no UserInfo table or AccountDeletionWorker. Tenants were not changed.`,
    );
  }
  const owned = { UserInfoTable: userInfoTable, AccountDeletionWorker: workerFunction };
  const prefix = `filone-${stage}-`;
  const mismatched = Object.entries(owned).filter(([, name]) => !name.includes(prefix));
  if (mismatched.length > 0) {
    throw new ContractTenantUnlockError(
      `Stage mismatch: --stage "${stage}" resolved ${mismatched.map(([, name]) => name).join(', ')}. Tenants were not changed.`,
    );
  }

  const awsRegion = awsRegionForStage(stage);
  const lambdaEnv = applyShellOverrides(
    await readLambdaEnv(new LambdaClient({ region: awsRegion }), workerFunction, [
      ...ORCHESTRATOR_ENV_NAMES,
    ]),
    process.env,
  );
  if (lambdaEnv.FILONE_STAGE !== stage) {
    throw new ContractTenantUnlockError(
      `${workerFunction} runs as stage "${lambdaEnv.FILONE_STAGE}", not "${stage}". Tenants were not changed.`,
    );
  }

  const secrets = Object.fromEntries(
    orchestratorSecrets(lambdaEnv).map((name) => [name, readStageSecret(stage, name)]),
  );
  Object.assign(
    process.env,
    orchestratorProcessEnv({
      stage,
      lambdaEnv,
      secrets,
      userInfoTable,
    }),
    { AWS_REGION: awsRegion },
  );

  const { syncTenantStatusInProvisionedNetworks } =
    await import('@filone/backend/src/lib/region-helpers.ts');
  const { isOrgDeletedOrDeleting } = await import('@filone/backend/src/lib/org-profile.ts');
  if (await isOrgDeletedOrDeleting(orgId)) {
    throw new ContractTenantUnlockError(`${DELETING_ORG_TENANT_MESSAGE} Tenants were not changed.`);
  }

  const { lines, failed } = summarizeOutcomes(
    await syncTenantStatusInProvisionedNetworks(orgId, 'active', { consistent: true }),
  );
  console.log('Tenants:');
  for (const line of lines) console.log(line);
  if (failed) {
    throw new ContractTenantUnlockError(
      'Not every network was set active. A not-found tenant needs investigating; an error can be retried.',
    );
  }
}
