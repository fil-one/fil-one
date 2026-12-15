// The conversion sets every provisioned tenant active, then reads them again.
// A tenant that is still changing, missing, or failed is not treated as done.

import { ContractConversionRefused } from './contract-conversion-terms.ts';
import type { TenantSyncOutcome } from './region-helpers.ts';

export async function activateConversionTenants(
  orgId: string,
  sync: (
    orgId: string,
    status: 'active',
    options: { consistent: true },
  ) => Promise<TenantSyncOutcome[]>,
): Promise<void> {
  const first = await sync(orgId, 'active', { consistent: true });
  const failed = first.filter(
    (outcome) => outcome.outcome === 'error' || outcome.outcome === 'not-found',
  );
  if (failed.length > 0) {
    throw new ContractConversionRefused('tenants_not_active', 'A tenant could not be set active.');
  }
  const checked = await sync(orgId, 'active', { consistent: true });
  const stillChanging = checked.filter(
    (outcome) => outcome.outcome !== 'in-sync' && outcome.outcome !== 'skipped',
  );
  if (stillChanging.length > 0) {
    throw new ContractConversionRefused(
      'tenants_not_active',
      'A tenant was not active after the status sync.',
    );
  }
}
