import { describe, expect, it } from 'vitest';

import {
  CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT,
  CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM,
  customerUsageDashboardAssumeRolePolicy,
  customerUsageDashboardEnvironments,
  customerUsageDashboardInlinePolicy,
  customerUsageDashboardRoleName,
} from './customer-usage-dashboard-access.ts';

const FILONE_ACCOUNT_IDS = ['654654381893', '811430801166'];
const LOOKED_UP_PROVIDER_ARN =
  'arn:aws:iam::111111111111:oidc-provider/oidc.vercel.com/filecoin-foundations-projects';

describe('customerUsageDashboardEnvironments', () => {
  it('trusts only the production deployment when the stage is production', () => {
    expect(customerUsageDashboardEnvironments('production')).toStrictEqual(['production']);
  });

  it('trusts production and preview deployments when the stage is staging', () => {
    expect(customerUsageDashboardEnvironments('staging')).toStrictEqual(['production', 'preview']);
  });
});

describe('customerUsageDashboardRoleName', () => {
  it('keeps the staging and production names within the IAM limit', () => {
    expect(customerUsageDashboardRoleName('staging').length).toBeLessThanOrEqual(64);
    expect(customerUsageDashboardRoleName('production')).toBe(
      'filone-production-customer-usage-dashboard',
    );
  });

  it('refuses a stage whose role name would exceed 64 characters', () => {
    const stage = 's'.repeat(40);

    expect(() => customerUsageDashboardRoleName(stage)).toThrow(/64/);
  });
});

describe('customerUsageDashboardAssumeRolePolicy', () => {
  it('trusts only the dashboard project on the looked-up provider', () => {
    expect(
      customerUsageDashboardAssumeRolePolicy({
        teamSlug: CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM,
        projectName: CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT,
        providerArn: LOOKED_UP_PROVIDER_ARN,
        environments: customerUsageDashboardEnvironments('production'),
      }),
    ).toStrictEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Federated: LOOKED_UP_PROVIDER_ARN },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: {
            StringEquals: {
              'oidc.vercel.com/filecoin-foundations-projects:aud':
                'https://vercel.com/filecoin-foundations-projects',
              'oidc.vercel.com/filecoin-foundations-projects:sub': [
                'owner:filecoin-foundations-projects:project:customer-usage-dashboard:environment:production',
              ],
            },
          },
        },
      ],
    });
  });

  it('names no Fil One account in the trust it builds', () => {
    const text = JSON.stringify(
      customerUsageDashboardAssumeRolePolicy({
        teamSlug: CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM,
        projectName: CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT,
        providerArn: LOOKED_UP_PROVIDER_ARN,
        environments: customerUsageDashboardEnvironments('staging'),
      }),
    );
    for (const accountId of FILONE_ACCOUNT_IDS) {
      expect(text, accountId).not.toContain(accountId);
    }
    expect(text).not.toContain('000000000000');
  });
});

describe('customerUsageDashboardInlinePolicy', () => {
  it('allows invoke of only the trial-limit function', () => {
    const lambdaArn = 'arn:aws:lambda:us-east-2:111111111111:function:trial-limit-change';

    expect(customerUsageDashboardInlinePolicy(lambdaArn)).toStrictEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['lambda:InvokeFunction'],
          Resource: lambdaArn,
        },
      ],
    });
  });
});
