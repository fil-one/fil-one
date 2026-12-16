import { afterEach, describe, expect, it, vi } from 'vitest';

const syncTenants = vi.hoisted(() => vi.fn());
const orgIsDeleting = vi.hoisted(() => vi.fn(async () => true));

vi.mock('@filone/backend/src/lib/region-helpers.ts', () => ({
  syncTenantStatusInProvisionedNetworks: syncTenants,
}));

vi.mock('@filone/backend/src/lib/org-profile.ts', () => ({
  isOrgDeletedOrDeleting: orgIsDeleting,
}));

vi.mock('./stage.ts', () => ({
  exportStageState: vi.fn(() => []),
  findResourceName: vi.fn((_resources: unknown, _type: string, suffix: string) =>
    suffix.includes('UserInfo') ? 'filone-test-UserInfoTable' : 'filone-test-AccountDeletionWorker',
  ),
  awsRegionForStage: vi.fn(() => 'us-east-1'),
}));

vi.mock('./forge-network.ts', () => ({
  applyShellOverrides: (env: Record<string, string | undefined>) => env,
  readLambdaEnv: vi.fn(async () => ({ FILONE_STAGE: 'test' })),
  readStageSecret: vi.fn(() => {
    throw new Error('readStageSecret must not run');
  }),
}));

import { ContractTenantUnlockError, setOrgTenantsActive } from './stage-tenant-unlock.ts';

const envSnapshot = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  Object.assign(process.env, envSnapshot);
  syncTenants.mockClear();
  orgIsDeleting.mockClear();
});

describe('setOrgTenantsActive', () => {
  it('does not set tenants active when the org is being deleted', async () => {
    orgIsDeleting.mockResolvedValue(true);

    await expect(setOrgTenantsActive('test', 'any-org')).rejects.toThrow(ContractTenantUnlockError);
    await expect(setOrgTenantsActive('test', 'any-org')).rejects.toThrow(
      'The org is being deleted, or has no profile. Tenants were not changed.',
    );
    expect(orgIsDeleting).toHaveBeenCalledWith('any-org');
    expect(syncTenants).not.toHaveBeenCalled();
  });
});
