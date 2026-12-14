import { readBilling, requireTrialAccountId, type TrialRowDeps } from './extend-trial-rows.ts';

/**
 * What `getTrialInfo` returns. Caps are the raw billing attributes: null when
 * the attribute is absent, and a stored zero stays zero. This is not the
 * effective cap `GET /api/billing` resolves.
 */
export interface TrialInfo {
  orgId: string;
  trialEndsAt: string | null;
  trialStorageLimitBytes: number | null;
  trialEgressLimitBytes: number | null;
  found: boolean;
}

/**
 * Read one org's trial end from BillingTable.
 *
 * A single GetItem of `ORG#{orgId}` / `SUBSCRIPTION`. No Stripe call and no
 * write. A missing row is `found: false` with null fields. A row that does
 * not store `trialEndsAt` is `found: true` with a null trial end.
 */
export async function getTrialInfo(orgId: string, deps: TrialRowDeps): Promise<TrialInfo> {
  const id = requireTrialAccountId(orgId);
  const row = await readBilling(id, deps);
  if (!row) {
    return {
      orgId: id,
      trialEndsAt: null,
      trialStorageLimitBytes: null,
      trialEgressLimitBytes: null,
      found: false,
    };
  }
  const trialEndsAt = row.trialEndsAt?.trim() ?? '';
  return {
    orgId: id,
    trialEndsAt: trialEndsAt || null,
    trialStorageLimitBytes: row.trialStorageLimitBytes ?? null,
    trialEgressLimitBytes: row.trialEgressLimitBytes ?? null,
    found: true,
  };
}
