import { describe, expect, it, vi } from 'vitest';

import { activateConversionTenants } from './contract-conversion-tenants.ts';
import type { TenantSyncOutcome } from './region-helpers.ts';

function outcome(kind: TenantSyncOutcome['outcome']): TenantSyncOutcome {
  return { orchestratorId: 'any-region', tenantId: 'tenant-any', outcome: kind };
}

describe('activateConversionTenants', () => {
  it('syncs active twice and accepts a tenant that stays in sync', async () => {
    const sync = vi
      .fn()
      .mockResolvedValueOnce([outcome('updated')])
      .mockResolvedValueOnce([outcome('in-sync')]);

    await activateConversionTenants('any-org', sync);

    expect(sync.mock.calls).toStrictEqual([
      ['any-org', 'active', { consistent: true }],
      ['any-org', 'active', { consistent: true }],
    ]);
  });

  it('stops before the second read when the first sync cannot set a tenant active', async () => {
    const sync = vi.fn().mockResolvedValueOnce([outcome('not-found')]);

    await expect(activateConversionTenants('any-org', sync)).rejects.toMatchObject({
      code: 'tenants_not_active',
    });
    expect(sync.mock.calls).toStrictEqual([['any-org', 'active', { consistent: true }]]);
  });

  it('refuses when a tenant is still changing after the second sync', async () => {
    const sync = vi
      .fn()
      .mockResolvedValueOnce([outcome('updated')])
      .mockResolvedValueOnce([outcome('updated')]);

    await expect(activateConversionTenants('any-org', sync)).rejects.toMatchObject({
      code: 'tenants_not_active',
      message: 'A tenant was not active after the status sync.',
    });
  });
});
