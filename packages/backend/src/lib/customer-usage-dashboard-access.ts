// Identity policy and trust for the Customer Usage Dashboard role.
//
// The dashboard, running on Vercel, assumes one role through the account's
// existing Vercel OIDC provider — the same provider the s3-auditbroker roles
// already trust. The role is created only for staging and production, and its
// trust is this constant data plus the provider ARN looked up at deploy time.
// Nothing here reads deploy-time environment variables, so a deploy that
// forgets a variable cannot replace the trust with a placeholder.
//
// customerUsageDashboardInlinePolicy invokes one function. sst.config.ts
// attaches it to TrialLimitChange on staging and production, and also to
// ContractConversion on production.

export const CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM = 'filecoin-foundations-projects';

/** The Vercel project slug. A rename of that project has to change this too. */
export const CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT = 'customer-usage-dashboard';

const IAM_ROLE_NAME_MAX_LENGTH = 64;

export interface CustomerUsageDashboardOidcTrust {
  teamSlug: string;
  projectName: string;
  /** ARN returned by looking up the account's existing OIDC provider. */
  providerArn: string;
  environments: readonly string[];
}

/**
 * Production trusts only the production deployment. Staging also trusts
 * preview deployments, matching the s3-auditbroker billing-read role: a
 * preview can reach staging, and neither preview nor staging can reach
 * production.
 */
export function customerUsageDashboardEnvironments(
  stage: 'staging' | 'production',
): readonly string[] {
  return stage === 'production' ? ['production'] : ['production', 'preview'];
}

/** The role name for one stage. IAM rejects a name longer than 64 characters. */
export function customerUsageDashboardRoleName(stage: string): string {
  const name = `filone-${stage}-customer-usage-dashboard`;
  if (name.length > IAM_ROLE_NAME_MAX_LENGTH) {
    throw new Error(
      `Role name is ${name.length} characters; IAM allows ${IAM_ROLE_NAME_MAX_LENGTH}.`,
    );
  }
  return name;
}

export interface AssumeRolePolicy {
  Version: '2012-10-17';
  Statement: Array<{
    Effect: 'Allow';
    Principal: { Federated: string };
    Action: 'sts:AssumeRoleWithWebIdentity';
    Condition: { StringEquals: Record<string, string | string[]> };
  }>;
}

/** Trust policy: Vercel OIDC for the dashboard's team, project, and environments. */
export function customerUsageDashboardAssumeRolePolicy(
  trust: CustomerUsageDashboardOidcTrust,
): AssumeRolePolicy {
  const prefix = `oidc.vercel.com/${trust.teamSlug}`;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { Federated: trust.providerArn },
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: {
          StringEquals: {
            [`${prefix}:aud`]: `https://vercel.com/${trust.teamSlug}`,
            [`${prefix}:sub`]: trust.environments.map(
              (environment) =>
                `owner:${trust.teamSlug}:project:${trust.projectName}:environment:${environment}`,
            ),
          },
        },
      },
    ],
  };
}

export interface InvokePolicy<T> {
  Version: '2012-10-17';
  Statement: Array<{
    Effect: 'Allow';
    Action: ['lambda:InvokeFunction'];
    Resource: T;
  }>;
}

/** Identity policy: invoke this function, and nothing else. Same-account invoke needs no resource policy. */
export function customerUsageDashboardInlinePolicy<T>(lambdaArn: T): InvokePolicy<T> {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: ['lambda:InvokeFunction'],
        Resource: lambdaArn,
      },
    ],
  };
}
