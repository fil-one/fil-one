import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const sstConfig = readFileSync(new URL('../../../../sst.config.ts', import.meta.url), 'utf8');

interface ContractConversionStage {
  apply: string;
  card: string;
  allowlist: string;
  approvers: string;
  comp: string;
}

interface InvokeGrant {
  name: string;
  resource: string;
}

describe('production contract conversion configuration', () => {
  it('pins production allowlists and keeps apply and card off', () => {
    const stages = readContractConversionStages(sstConfig);

    expect({
      production: stages.production,
      applyEnabled: readConst(sstConfig, 'contractConversionApplyEnabled'),
      cardEnabled: readConst(sstConfig, 'contractCardConversionEnabled'),
      environment: {
        CONTRACT_CONVERSION_APPLY_ENABLED: readEnvironment(
          sstConfig,
          'CONTRACT_CONVERSION_APPLY_ENABLED',
        ),
        CONTRACT_CARD_CONVERSION_ENABLED: readEnvironment(
          sstConfig,
          'CONTRACT_CARD_CONVERSION_ENABLED',
        ),
        CONTRACT_CONVERSION_ALLOWLIST: readEnvironment(sstConfig, 'CONTRACT_CONVERSION_ALLOWLIST'),
        CONTRACT_CONVERSION_APPROVER_ALLOWLIST: readEnvironment(
          sstConfig,
          'CONTRACT_CONVERSION_APPROVER_ALLOWLIST',
        ),
        CONTRACT_CONVERSION_COMP_ALLOWLIST: readEnvironment(
          sstConfig,
          'CONTRACT_CONVERSION_COMP_ALLOWLIST',
        ),
      },
    }).toStrictEqual({
      production: {
        apply: 'false',
        card: 'false',
        allowlist: 'dominick@fil.org',
        approvers: 'dominick@fil.org,james@fil.org',
        comp: '',
      },
      applyEnabled: 'contractConversionStage.apply',
      cardEnabled: 'contractConversionStage.card',
      environment: {
        CONTRACT_CONVERSION_APPLY_ENABLED: 'contractConversionApplyEnabled',
        CONTRACT_CARD_CONVERSION_ENABLED: 'contractCardConversionEnabled',
        CONTRACT_CONVERSION_ALLOWLIST: 'contractConversionStage.allowlist',
        CONTRACT_CONVERSION_APPROVER_ALLOWLIST: 'contractConversionStage.approvers',
        CONTRACT_CONVERSION_COMP_ALLOWLIST: 'contractConversionStage.comp',
      },
    });
  });

  it('leaves contract conversion closed on every stage other than production', () => {
    expect(readContractConversionStages(sstConfig).other).toStrictEqual({
      apply: 'false',
      card: 'false',
      allowlist: '',
      approvers: '',
      comp: '',
    });
  });

  it('grants ContractConversion invoke only on the production dashboard role and keeps the trial-limit policy', () => {
    const role = readDashboardRole(sstConfig);
    const grants = readDashboardInvokeGrants(role);

    expect({
      roleName: roleNameExpression(role),
      shared: grants.shared,
      production: grants.production,
      otherStages: grants.otherStages,
    }).toStrictEqual({
      roleName: 'customerUsageDashboardRoleName(stageName)',
      shared: [{ name: 'invoke-trial-limit-change', resource: 'trialLimitChange.arn' }],
      production: [{ name: 'invoke-contract-conversion', resource: 'contractConversion.arn' }],
      otherStages: [],
    });
  });
});

function readContractConversionStages(source: string): {
  production: ContractConversionStage;
  other: ContractConversionStage;
} {
  const marker = 'const contractConversionStage = isProduction';
  const start = source.indexOf(marker);
  const again = source.indexOf(marker, start + marker.length);
  if (start < 0 || again >= 0) {
    throw new Error('sst.config.ts must declare contractConversionStage once.');
  }
  const match = source
    .slice(start)
    .match(/const contractConversionStage = isProduction\s*\?\s*\{([^}]*)\}\s*:\s*\{([^}]*)\}/);
  if (!match?.[1] || !match[2]) {
    throw new Error('contractConversionStage must be a production ternary of two object literals.');
  }
  return { production: stageFields(match[1]), other: stageFields(match[2]) };
}

function stageFields(body: string): ContractConversionStage {
  const fields = Object.fromEntries(
    [...body.matchAll(/(\w+):\s*'([^']*)'/g)].map((entry) => [entry[1], entry[2]]),
  );
  return {
    apply: requiredField(fields, 'apply'),
    card: requiredField(fields, 'card'),
    allowlist: requiredField(fields, 'allowlist'),
    approvers: requiredField(fields, 'approvers'),
    comp: requiredField(fields, 'comp'),
  };
}

function requiredField(fields: Record<string, string | undefined>, name: string): string {
  const value = fields[name];
  if (value === undefined) throw new Error(`contractConversionStage is missing ${name}.`);
  return value;
}

function readConst(source: string, name: string): string {
  const match = source.match(new RegExp(`const ${name} = ([^;]+);`));
  if (!match?.[1]) throw new Error(`Missing const ${name}.`);
  return match[1].trim();
}

function readEnvironment(source: string, name: string): string {
  const match = source.match(new RegExp(`${name}:\\s*([^,\\n]+)`));
  if (!match?.[1]) throw new Error(`Missing environment ${name}.`);
  return match[1].trim();
}

function readDashboardRole(source: string): string {
  const start = source.indexOf("new aws.iam.Role('CustomerUsageDashboardRole'");
  const end = source.indexOf(
    'customerUsageDashboardRoleArn = customerUsageDashboardRole.arn',
    start,
  );
  if (start < 0 || end < 0) throw new Error('CustomerUsageDashboardRole is missing.');
  return source.slice(start, end);
}

function roleNameExpression(role: string): string {
  const match = role.match(/name:\s*(customerUsageDashboardRoleName\([^)]+\))/);
  if (!match?.[1]) throw new Error('CustomerUsageDashboardRole has no role name expression.');
  return match[1];
}

function readDashboardInvokeGrants(role: string): {
  shared: InvokeGrant[];
  production: InvokeGrant[];
  otherStages: InvokeGrant[];
} {
  const match = role.match(
    /inlinePolicies:\s*\[([\s\S]*?)stageName === 'production'\s*\?\s*\[([\s\S]*?)\]\s*:\s*\[([\s\S]*?)\]/,
  );
  if (!match?.[1] || match[2] === undefined || match[3] === undefined) {
    throw new Error(
      'The dashboard role must keep a shared invoke policy and add ContractConversion only when stageName is production.',
    );
  }
  return {
    shared: invokeGrants(match[1]),
    production: invokeGrants(match[2]),
    otherStages: invokeGrants(match[3]),
  };
}

function invokeGrants(body: string): InvokeGrant[] {
  return [
    ...body.matchAll(/name:\s*'([^']+)'[\s\S]*?customerUsageDashboardInlinePolicy\(([^)]+)\)/g),
  ].map((entry) => ({ name: entry[1] ?? '', resource: entry[2] ?? '' }));
}
