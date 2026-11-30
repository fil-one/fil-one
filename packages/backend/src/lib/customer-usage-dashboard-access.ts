// The IAM the Customer Usage Dashboard needs to change a trial.
//
// The dashboard, running on Vercel, assumes one role through Vercel's OIDC
// provider. That role's only permission is `lambda:InvokeFunction` on the
// trial-limit function. The trust below is configuration: the defaults are
// placeholders, and none of them is a Fil One account id. Set the
// CUSTOMER_USAGE_DASHBOARD_VERCEL_* variables at deploy time to point the
// trust at the dashboard's team, project, and the account's OIDC provider.

export interface CustomerUsageDashboardOidcTrust {
  teamSlug: string;
  projectName: string;
  /** ARN of the account's Vercel OIDC provider. A placeholder until configured. */
  providerArn: string;
  environments: readonly string[];
}

/**
 * Safe to deploy as-is. `000000000000` is not a Fil One account; it keeps the
 * provider ARN shaped like an ARN until an operator replaces it.
 */
export const PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC: CustomerUsageDashboardOidcTrust = {
  teamSlug: 'placeholder-team',
  projectName: 'placeholder-customer-usage-dashboard',
  providerArn: 'arn:aws:iam::000000000000:oidc-provider/oidc.vercel.com/placeholder-team',
  environments: ['production'],
};

export function readCustomerUsageDashboardOidcTrust(
  env: Record<string, string | undefined>,
): CustomerUsageDashboardOidcTrust {
  const listed = env.CUSTOMER_USAGE_DASHBOARD_VERCEL_ENVIRONMENTS;
  return {
    teamSlug: orPlaceholder(
      env.CUSTOMER_USAGE_DASHBOARD_VERCEL_TEAM_SLUG,
      PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC.teamSlug,
    ),
    projectName: orPlaceholder(
      env.CUSTOMER_USAGE_DASHBOARD_VERCEL_PROJECT,
      PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC.projectName,
    ),
    providerArn: orPlaceholder(
      env.CUSTOMER_USAGE_DASHBOARD_VERCEL_OIDC_PROVIDER_ARN,
      PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC.providerArn,
    ),
    environments: listed
      ? listed
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
      : [...PLACEHOLDER_CUSTOMER_USAGE_DASHBOARD_OIDC.environments],
  };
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

/** Trust policy: Vercel OIDC for the configured team, project, and environments. */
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

/** Identity policy: invoke this function, and nothing else. */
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

export interface InvokePermission<F, P> {
  action: 'lambda:InvokeFunction';
  function: F;
  principal: P;
}

/** Resource policy: the dashboard role may invoke the function. */
export function customerUsageDashboardInvokePermission<F, P>(
  functionName: F,
  principal: P,
): InvokePermission<F, P> {
  return {
    action: 'lambda:InvokeFunction',
    function: functionName,
    principal,
  };
}

function orPlaceholder(value: string | undefined, placeholder: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : placeholder;
}
