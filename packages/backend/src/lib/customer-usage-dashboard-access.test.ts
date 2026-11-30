import { describe, expect, it } from 'vitest';

import {
  PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC,
  customerUsageDashboardAssumeRolePolicy,
  customerUsageDashboardInlinePolicy,
  customerUsageDashboardInvokePermission,
  readCustomerUsageDashboardOidcTrust,
} from './customer-usage-dashboard-access.ts';

const FILONE_ACCOUNT_IDS = ['654654381893', '811430801166'];

describe('readCustomerUsageDashboardOidcTrust', () => {
  it('uses placeholders, including a non-account, when nothing is configured', () => {
    expect(readCustomerUsageDashboardOidcTrust({})).toStrictEqual(
      PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC,
    );
    const text = JSON.stringify(PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC);
    for (const accountId of FILONE_ACCOUNT_IDS) {
      expect(text, accountId).not.toContain(accountId);
    }
    expect(PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC.providerArn).toContain('000000000000');
  });

  it('reads the team, project, provider and environments it is given', () => {
    expect(
      readCustomerUsageDashboardOidcTrust({
        CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM_SLUG: 'example-team',
        CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT: 'example-dashboard',
        CUSTOMER_USAGE_DASHBOARD_VERCEL_OIDC_PROVIDER_ARN:
          'arn:aws:iam::000000000000:oidc-provider/oidc.vercel.com/example-team',
        CUSTOMER_USAGE_DASHBOARD_VERCEL_ENVIRONMENTS: 'production, preview',
      }),
    ).toStrictEqual({
      teamSlug: 'example-team',
      projectName: 'example-dashboard',
      providerArn: 'arn:aws:iam::000000000000:oidc-provider/oidc.vercel.com/example-team',
      environments: ['production', 'preview'],
    });
  });
});

describe('customerUsageDashboardAssumeRolePolicy', () => {
  it('trusts only the configured Vercel OIDC subject and audience', () => {
    const trust = {
      teamSlug: 'example-team',
      projectName: 'example-dashboard',
      providerArn: 'arn:aws:iam::000000000000:oidc-provider/oidc.vercel.com/example-team',
      environments: ['production'],
    };

    expect(customerUsageDashboardAssumeRolePolicy(trust)).toStrictEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Federated: trust.providerArn },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: {
            StringEquals: {
              'oidc.vercel.com/example-team:aud': 'https://vercel.com/example-team',
              'oidc.vercel.com/example-team:sub': [
                'owner:example-team:project:example-dashboard:environment:production',
              ],
            },
          },
        },
      ],
    });
  });

  it('names no Fil One account in the placeholder trust', () => {
    const text = JSON.stringify(
      customerUsageDashboardAssumeRolePolicy(PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC),
    );
    for (const accountId of FILONE_ACCOUNT_IDS) {
      expect(text, accountId).not.toContain(accountId);
    }
  });
});

describe('customerUsageDashboardInlinePolicy', () => {
  it('allows invoke of only the trial-limit function', () => {
    const lambdaArn = 'arn:aws:lambda:us-east-2:000000000000:function:trial-limit-change';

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

describe('customerUsageDashboardInvokePermission', () => {
  it('grants the dashboard role invoke and no other action', () => {
    expect(
      customerUsageDashboardInvokePermission(
        'trial-limit-change',
        'arn:aws:iam::000000000000:role/dashboard',
      ),
    ).toStrictEqual({
      action: 'lambda:InvokeFunction',
      function: 'trial-limit-change',
      principal: 'arn:aws:iam::000000000000:role/dashboard',
    });
  });
});
