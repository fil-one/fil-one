/**
 * The `sst` module every handler test mocks:
 *
 * ```ts
 * vi.mock('sst', () => sstResourceMock());
 * ```
 *
 * Adding a resource is then one edit here rather than one per test file. Extra
 * or replacement resources go in the argument; a resource a second test needs
 * belongs in the list below.
 *
 * Its own file, and deliberately importing nothing: `vi.mock` factories are
 * hoisted above the imports, so a factory reaching a module that itself imports
 * `sst` reads that module's binding before it is initialized. A leaf module
 * cannot.
 */
export function sstResourceMock(resources: Record<string, unknown> = {}): {
  Resource: Record<string, unknown>;
} {
  const linked: Record<string, unknown> = {
    UserInfoTable: { name: 'UserInfoTable' },
    OrgTable: { name: 'OrgTable' },
    // The link is `AuditLog`, a narrowed wrapper around the table; the name it
    // carries is the table's own, which is what every TableName assertion
    // matches on.
    AuditLog: { name: 'AuditTable' },
    OrgLogoBucket: { name: 'OrgLogoBucket' },
    OrgLogoBucketName: { name: 'OrgLogoBucket' },
    // `/me` reads this to compute `billingActive` for every caller, so any
    // test that calls it needs the table named even when billing itself
    // isn't what the test is about.
    BillingTable: { name: 'BillingTable' },
    Auth0ClientId: { value: 'test-client-id' },
    Auth0ClientSecret: { value: 'test-client-secret' },
    Auth0MgmtClientId: { value: 'test-mgmt-client-id' },
    Auth0MgmtClientSecret: { value: 'test-mgmt-client-secret' },
    Auth0MgmtRuntimeClientId: { value: 'test-mgmt-runtime-client-id' },
    Auth0MgmtRuntimeClientSecret: { value: 'test-mgmt-runtime-client-secret' },
    AuroraBackofficeToken: { value: 'test-aurora-token' },
    HubSpotServiceKey: { value: 'test-hubspot-key' },
    SendGridApiKey: { value: 'test-sendgrid-key' },
    ContractConversionStripeKey: { value: 'test-contract-conversion-key' },
    ContractCardSetupTokenKey: { value: 'test-card-setup-token-key' },
    ...resources,
  };
  return {
    Resource: new Proxy(linked, {
      get(target, prop, receiver) {
        if (typeof prop !== 'string') return Reflect.get(target, prop, receiver);
        if (!Object.hasOwn(target, prop)) {
          throw new Error(`SST resource ${prop} is not linked.`);
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
}
