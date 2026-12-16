import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sst', () => ({
  Resource: {
    UserInfoTable: { name: 'UserInfoTable' },
    BillingTable: { name: 'BillingTable' },
    OrgLogoBucket: { name: 'OrgLogoBucket' },
    OrgLogoBucketName: { name: 'OrgLogoBucket' },
  },
}));

import { buildContractProfileNotDeletingCheck } from './contract-conversion-commit.ts';
import { billingKey, profileKey } from './contract-conversion.ts';
import { orgNotDeletingCheckIn } from './org-profile.ts';
import { SubscriptionKeys } from './subscription-store.ts';

describe('contract conversion keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the billing key SubscriptionKeys builds', () => {
    expect(billingKey('any-org')).toStrictEqual({
      pk: { S: SubscriptionKeys.orgPk('any-org') },
      sk: { S: SubscriptionKeys.sk() },
    });
  });

  it('checks the same profile fence account deletion checks', () => {
    const orgId = 'any-org';
    const production = orgNotDeletingCheckIn('UserInfoTable', orgId);

    expect(buildContractProfileNotDeletingCheck('UserInfoTable', orgId)).toStrictEqual(production);
    expect(profileKey(orgId)).toStrictEqual(production.ConditionCheck?.Key);
  });
});
