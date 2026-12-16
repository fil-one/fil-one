import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  S3Client,
  NoSuchBucket,
  CreateBucketCommand,
  DeleteBucketCommand,
  ListBucketsCommand,
  PutBucketVersioningCommand,
  PutObjectLockConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { S3Region } from '@filone/shared';
import type { Client } from '@filone/orchestrator-client';

vi.mock('sst', () => ({
  Resource: {
    UserInfoTable: { name: 'UserInfoTable' },
  },
}));

// The generated SDK is mocked at the module boundary. `createClient` returns a
// sentinel that must appear as the `client` field on every SDK call; each
// operation returns the hey-api `{ data, error, response }` result shape.
const MOCK_CLIENT = 'mock-management-client';
const mockCreateClient = vi.fn((_config: Record<string, unknown>) => MOCK_CLIENT);
const mockSetStatus = vi.fn((_o: Record<string, unknown>) => ({}));
const mockGetTenant = vi.fn((_o: Record<string, unknown>) => ({}));
const mockCreateAccessKey = vi.fn((_o: Record<string, unknown>) => ({}));
const mockListAccessKeys = vi.fn((_o: Record<string, unknown>) => ({}));
const mockDeleteAccessKey = vi.fn((_o: Record<string, unknown>) => ({}));
const mockDeleteTenant = vi.fn((_o: Record<string, unknown>) => ({}));
const mockGetTenantMetrics = vi.fn((_o: Record<string, unknown>) => ({}));
const mockGetBucketMetrics = vi.fn((_o: Record<string, unknown>) => ({}));
const mockGetPrincipalAccess = vi.fn((_o: Record<string, unknown>) => ({}));

vi.mock('@filone/orchestrator-client', () => ({
  createClient: (config: Record<string, unknown>) => mockCreateClient(config),
  postTenantsByTenantIdStatus: (o: Record<string, unknown>) => mockSetStatus(o),
  getTenantsByTenantId: (o: Record<string, unknown>) => mockGetTenant(o),
  deleteTenantsByTenantId: (o: Record<string, unknown>) => mockDeleteTenant(o),
  postTenantsByTenantIdAccessKeys: (o: Record<string, unknown>) => mockCreateAccessKey(o),
  getTenantsByTenantIdAccessKeys: (o: Record<string, unknown>) => mockListAccessKeys(o),
  deleteTenantsByTenantIdAccessKeysByAccessKeyId: (o: Record<string, unknown>) =>
    mockDeleteAccessKey(o),
  getTenantsByTenantIdMetrics: (o: Record<string, unknown>) => mockGetTenantMetrics(o),
  getTenantsByTenantIdBucketsByBucketNameMetrics: (o: Record<string, unknown>) =>
    mockGetBucketMetrics(o),
  getTenantsByTenantIdPrincipalsByPrincipalIdAccess: (o: Record<string, unknown>) =>
    mockGetPrincipalAccess(o),
}));

vi.mock('./metrics.ts', () => ({
  instrumentClient: vi.fn(),
}));

// putBucketPolicy adds If-None-Match through command middleware, which the S3
// client mock never runs, so the header can only be checked in the arguments
// putBucketPolicy is called with.
const { mockPutBucketPolicy } = vi.hoisted(() => ({ mockPutBucketPolicy: vi.fn() }));
vi.mock('../s3-bucket-operations.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../s3-bucket-operations.ts')>()),
  putBucketPolicy: (...args: unknown[]) => mockPutBucketPolicy(...args),
}));

const ddbMock = mockClient(DynamoDBClient);
const ssmMock = mockClient(SSMClient);
const s3Mock = mockClient(S3Client);

import {
  PolicyPublishError,
  AccessKeyAlreadyExistsError,
  AccessKeyConcurrentChangeError,
  AccessKeyValidationError,
  BucketAlreadyExistsError,
  BucketConfigurationError,
  BucketPolicyWriteError,
  BucketNotEmptyError,
  BucketNotFoundError,
  PolicyConflictError,
  PolicyValidationError,
  PrincipalNotFoundError,
} from '../errors.ts';
import { grantGetObjectToUser } from '../../test/bucket-policy-fixture.ts';
import type { IssueAccessKeyOpts, OrchestratorRequestOptions } from '../service-orchestrator.ts';
import { _resetS3CredentialsCacheForTesting } from '../s3-credentials.ts';
import { instrumentClient } from './metrics.ts';
import { FilOneOrchestrator, type FilOneOrchestratorConfig } from './orchestrator.ts';

// Distinct from the tenant id below, which is the same UUID as the org.
const USER_1 = '00000000-0000-0000-0000-000000000101';
const ALICE = '00000000-0000-0000-0000-00000000000a';

const orgId = '00000000-0000-0000-0000-000000000001';
// tenantId === orgId for Management API orchestrators (client-supplied UUID).
const tenantId = orgId;

// hey-api result-shape helpers.
function ok<T>(data: T, status = 200) {
  return { data, error: undefined, response: { status } };
}
function noContent(status = 204) {
  return { data: undefined, error: undefined, response: { status } };
}
function fail(status: number, message = 'error') {
  return { data: undefined, error: { message }, response: { status } };
}

function buildOrchestrator(overrides?: Pick<Partial<FilOneOrchestratorConfig>, 'api' | 'regions'>) {
  return new FilOneOrchestrator({
    id: 'forge',
    regions: overrides?.regions ?? [S3Region.UsEast1],
    stage: 'test',
    s3Endpoints: {
      [S3Region.UsEast1]: { endpointUrl: 'https://us-east-1.s3.test.example.com' },
    },
    api: overrides?.api ?? { baseUrl: 'https://api.example.com', accessToken: 'partner-key' },
  });
}

const orchestrator = buildOrchestrator();

function profileItem(attrs: Record<string, string>) {
  return Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, { S: v }]));
}

function stubS3Credentials() {
  ssmMock.on(GetParameterCommand).resolves({
    Parameter: { Value: JSON.stringify({ accessKeyId: 'AK1', secretAccessKey: 'SK1' }) },
  });
}

const emptyMetrics = {
  storage: { samples: [] },
  egress: { samples: [] },
  ingress: { samples: [] },
};

beforeEach(() => {
  ddbMock.reset();
  ssmMock.reset();
  s3Mock.reset();
  vi.clearAllMocks();
  _resetS3CredentialsCacheForTesting();
});

describe('FilOneOrchestrator config', () => {
  it('exposes the configured id and region', () => {
    expect(orchestrator.id).toBe('forge');
    expect(orchestrator.regions).toStrictEqual([S3Region.UsEast1]);
  });

  it('does not instrument an injected client', () => {
    buildOrchestrator({ api: { client: MOCK_CLIENT as unknown as Client } });
    expect(instrumentClient).not.toHaveBeenCalled();
  });

  it('builds and instruments a client from baseUrl + token settings', () => {
    buildOrchestrator({ api: { baseUrl: 'https://api.example.com', accessToken: 'partner-key' } });

    // Bearer credential is supplied as a lazy callback, never a literal.
    const config = mockCreateClient.mock.calls[0][0] as {
      baseUrl: string;
      auth: () => string;
    };
    expect(config.baseUrl).toBe('https://api.example.com');
    expect(config.auth()).toBe('partner-key');
    expect(instrumentClient).toHaveBeenCalledWith(MOCK_CLIENT, { apiName: 'forge-management' });
  });
});

describe('ensureTenantReady', () => {
  it('short-circuits to the stored tenantId via the id-derived PROFILE attribute', async () => {
    ddbMock.on(GetItemCommand).resolves({ Item: profileItem({ forgeTenantId: tenantId }) });

    const result = await orchestrator.ensureTenantReady(orgId);

    expect(result).toBe(tenantId);
    // putTenant is issued by tenant-setup; short-circuit means no create call.
    expect(mockCreateAccessKey).not.toHaveBeenCalled();
  });
});

describe('isTenantReady', () => {
  const cases: Record<
    string,
    { item: Record<string, string> | undefined; expected: string | null }
  > = {
    'PROFILE row is missing': { item: undefined, expected: null },
    'forgeTenantId is missing': { item: {}, expected: null },
    "only another orchestrator's attribute is set": {
      item: { fthTenantId: 'other' },
      expected: null,
    },
    'forgeTenantId is set': { item: { forgeTenantId: tenantId }, expected: tenantId },
  };

  for (const [desc, { item, expected }] of Object.entries(cases)) {
    it(`returns ${expected === null ? 'null' : 'tenantId'} when ${desc}`, () => {
      const result = orchestrator.isTenantReady(item ? profileItem(item) : undefined);
      expect(result).toBe(expected);
    });
  }
});

describe('updateTenantStatus', () => {
  for (const status of ['active', 'write-locked', 'disabled'] as const) {
    it(`passes "${status}" straight through to the status endpoint`, async () => {
      mockSetStatus.mockResolvedValue(noContent());

      await orchestrator.updateTenantStatus(tenantId, status);

      expect(mockSetStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          client: MOCK_CLIENT,
          path: { tenantId },
          body: { status },
          throwOnError: false,
        }),
      );
    });
  }

  it('throws when the status update fails', async () => {
    mockSetStatus.mockResolvedValue(fail(500, 'upstream error'));

    await expect(orchestrator.updateTenantStatus(tenantId, 'write-locked')).rejects.toThrow(
      `Failed to set tenant ${tenantId} status to "write-locked"`,
    );
  });
});

describe('deleteTenant', () => {
  it('disables the tenant before deleting it', async () => {
    mockSetStatus.mockResolvedValue(noContent());
    mockDeleteTenant.mockResolvedValue(noContent());

    await orchestrator.deleteTenant(tenantId);

    expect(mockSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ path: { tenantId }, body: { status: 'disabled' } }),
    );
    expect(mockDeleteTenant).toHaveBeenCalledWith(
      expect.objectContaining({ client: MOCK_CLIENT, path: { tenantId }, throwOnError: false }),
    );
    expect(mockSetStatus.mock.invocationCallOrder[0]!).toBeLessThan(
      mockDeleteTenant.mock.invocationCallOrder[0]!,
    );
  });

  it('re-disables and retries when a competing writer causes a 409', async () => {
    vi.useFakeTimers();
    mockSetStatus.mockResolvedValue(noContent());
    mockDeleteTenant
      .mockResolvedValueOnce(fail(409, 'tenant is not disabled'))
      .mockResolvedValue(noContent());

    const promise = orchestrator.deleteTenant(tenantId);
    await vi.runAllTimersAsync();
    await promise;

    expect(mockDeleteTenant).toHaveBeenCalledTimes(2);
    expect(mockSetStatus).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('treats a 404 from the delete as gone, without retrying', async () => {
    mockSetStatus.mockResolvedValue(noContent());
    mockDeleteTenant.mockResolvedValue(fail(404, 'not found'));

    await expect(orchestrator.deleteTenant(tenantId)).resolves.toBeUndefined();
    expect(mockDeleteTenant).toHaveBeenCalledTimes(1);
  });

  // The disable is only the delete's precondition; skipping the delete would
  // abandon a pass that failed partway through cleanup.
  it('still deletes when the tenant is already missing from the status call', async () => {
    mockSetStatus.mockResolvedValue(fail(404, 'not found'));
    mockDeleteTenant.mockResolvedValue(noContent());

    await expect(orchestrator.deleteTenant(tenantId)).resolves.toBeUndefined();
    expect(mockDeleteTenant).toHaveBeenCalledTimes(1);
    expect(mockSetStatus).toHaveBeenCalledTimes(1);
  });

  it('propagates a failing delete even when the status call 404s', async () => {
    vi.useFakeTimers();
    mockSetStatus.mockResolvedValue(fail(404, 'not found'));
    mockDeleteTenant.mockResolvedValue(fail(500, 'boom'));

    const promise = orchestrator.deleteTenant(tenantId).catch((e: unknown) => e);
    await vi.runAllTimersAsync();

    expect(await promise).toMatchObject({
      message: `Failed to delete forge tenant ${tenantId}`,
    });
    expect(mockDeleteTenant).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('still throws when the status call fails for any other reason', async () => {
    vi.useFakeTimers();
    mockSetStatus.mockResolvedValue(fail(500, 'boom'));
    mockDeleteTenant.mockResolvedValue(noContent());

    const promise = orchestrator.deleteTenant(tenantId).catch((e: unknown) => e);
    await vi.runAllTimersAsync();

    expect(await promise).toMatchObject({
      message: `Failed to set tenant ${tenantId} status to "disabled"`,
    });
    expect(mockDeleteTenant).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('throws once the retry budget is exhausted', async () => {
    vi.useFakeTimers();
    mockSetStatus.mockResolvedValue(noContent());
    mockDeleteTenant.mockResolvedValue(fail(500, 'boom'));

    const promise = orchestrator.deleteTenant(tenantId).catch((e: unknown) => e);
    await vi.runAllTimersAsync();

    expect(await promise).toMatchObject({
      message: `Failed to delete forge tenant ${tenantId}`,
    });
    // 1 initial + 3 retries
    expect(mockDeleteTenant).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });
});

describe('getTenantStatus', () => {
  it('returns the status from the tenant record', async () => {
    mockGetTenant.mockResolvedValue(ok({ tenantId, status: 'write-locked' }));

    const result = await orchestrator.getTenantStatus(tenantId);

    expect(result).toEqual({ kind: 'ok', status: 'write-locked' });
    expect(mockGetTenant).toHaveBeenCalledWith(
      expect.objectContaining({ client: MOCK_CLIENT, path: { tenantId }, throwOnError: false }),
    );
  });

  it('returns status undefined for an unmodeled upstream status', async () => {
    mockGetTenant.mockResolvedValue(ok({ tenantId, status: 'provisioning' }));

    const result = await orchestrator.getTenantStatus(tenantId);

    expect(result).toEqual({ kind: 'ok', status: undefined });
  });

  it('maps a 404 to not_found', async () => {
    mockGetTenant.mockResolvedValue(fail(404, 'nope'));

    await expect(orchestrator.getTenantStatus(tenantId)).resolves.toEqual({ kind: 'not_found' });
  });

  it('never throws: any other error result becomes an error probe', async () => {
    const result = fail(500, 'boom');
    mockGetTenant.mockResolvedValue(result);

    await expect(orchestrator.getTenantStatus(tenantId)).resolves.toEqual({
      kind: 'error',
      cause: result.error,
    });
  });

  it('never throws: a transport failure becomes an error probe', async () => {
    const cause = new Error('network down');
    mockGetTenant.mockRejectedValue(cause);

    await expect(orchestrator.getTenantStatus(tenantId)).resolves.toEqual({ kind: 'error', cause });
  });
});

describe('getS3ClientContext', () => {
  it('reads credentials from SSM and returns the configured endpoint context', async () => {
    stubS3Credentials();

    const ctx = await orchestrator.getS3ClientContext(tenantId, S3Region.UsEast1);

    expect(ctx).toEqual({
      endpointUrl: 'https://us-east-1.s3.test.example.com',
      region: 'us-east-1',
      credentials: { accessKeyId: 'AK1', secretAccessKey: 'SK1' },
      forcePathStyle: true,
      orchestratorId: 'forge',
      tenantId,
    });
    const [call] = ssmMock.commandCalls(GetParameterCommand);
    expect(call.args[0].input.Name).toBe(`/filone/test/forge-s3/access-key/${tenantId}`);
  });

  it('signs against the orchestrator region', async () => {
    stubS3Credentials();

    const ctx = await orchestrator.getS3ClientContext(tenantId, S3Region.UsEast1);

    expect(ctx.region).toBe('us-east-1');
  });
});

describe('createBucket', () => {
  beforeEach(stubS3Credentials);

  it('writes the policy after CreateBucket and before PutBucketVersioning', async () => {
    const callOrder: string[] = [];
    s3Mock.on(CreateBucketCommand).callsFake(() => callOrder.push('create'));
    s3Mock.on(PutBucketVersioningCommand).callsFake(() => callOrder.push('versioning'));
    mockPutBucketPolicy.mockImplementation(async () => {
      callOrder.push('policy');
      return { etag: '"e1"' };
    });

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
      versioning: true,
      policy: grantGetObjectToUser,
    });

    expect(callOrder).toStrictEqual(['create', 'policy', 'versioning']);
  });

  it('writes the first policy with If-None-Match *', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    mockPutBucketPolicy.mockResolvedValue({ etag: '"e1"' });

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
      policy: grantGetObjectToUser,
    });

    expect(mockPutBucketPolicy.mock.calls).toStrictEqual([
      [expect.any(S3Client), 'my-bucket', grantGetObjectToUser, { ifNoneMatch: '*' }],
    ]);
  });

  it('retries the first policy write after a PolicyConflictError', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    mockPutBucketPolicy
      .mockRejectedValueOnce(new PolicyConflictError())
      .mockResolvedValue({ etag: '"e1"' });

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
      policy: grantGetObjectToUser,
    });

    expect(mockPutBucketPolicy).toHaveBeenCalledTimes(2);
  });

  // The wrapper tells the handler the bucket exists; the cause is what it answers for.
  it("wraps a failed policy write in BucketPolicyWriteError carrying the write's own error", async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    const err = new PolicyValidationError('unknown principal');
    mockPutBucketPolicy.mockRejectedValue(err);

    const rejection = orchestrator
      .createBucket(tenantId, {
        region: S3Region.UsEast1,
        bucketName: 'my-bucket',
        policy: grantGetObjectToUser,
      })
      .catch((caught: unknown) => caught);

    await expect(rejection).resolves.toBeInstanceOf(BucketPolicyWriteError);
    await expect(rejection).resolves.toMatchObject({ bucketName: 'my-bucket', cause: err });
  });

  it('does not write a policy when the create has no policy', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
    });

    expect(mockPutBucketPolicy).not.toHaveBeenCalled();
  });

  it('issues a CreateBucketCommand for the given bucket name', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
    });

    const calls = s3Mock.commandCalls(CreateBucketCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({ Bucket: 'my-bucket' });
    expect(s3Mock.commandCalls(PutBucketVersioningCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(PutObjectLockConfigurationCommand)).toHaveLength(0);
  });

  it('maps BucketAlreadyOwnedByYou to BucketAlreadyExistsError', async () => {
    const err = new Error('Already exists');
    (err as Error & { name: string }).name = 'BucketAlreadyOwnedByYou';
    s3Mock.on(CreateBucketCommand).rejects(err);

    await expect(
      orchestrator.createBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'my-bucket' }),
    ).rejects.toBeInstanceOf(BucketAlreadyExistsError);
  });

  it('enables versioning, object lock and default retention when requested', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    s3Mock.on(PutBucketVersioningCommand).resolves({});
    s3Mock.on(PutObjectLockConfigurationCommand).resolves({});

    await orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
      versioning: true,
      lock: true,
      retention: { enabled: true, mode: 'governance', duration: 7, durationType: 'd' },
    });

    expect(s3Mock.commandCalls(CreateBucketCommand)[0].args[0].input).toMatchObject({
      Bucket: 'my-bucket',
      ObjectLockEnabledForBucket: true,
    });
    expect(s3Mock.commandCalls(PutBucketVersioningCommand)[0].args[0].input).toMatchObject({
      Bucket: 'my-bucket',
      VersioningConfiguration: { Status: 'Enabled' },
    });
    expect(s3Mock.commandCalls(PutObjectLockConfigurationCommand)[0].args[0].input).toMatchObject({
      Bucket: 'my-bucket',
      ObjectLockConfiguration: { Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 7 } } },
    });
  });

  it('retries a transient versioning failure then succeeds', async () => {
    vi.useFakeTimers();
    s3Mock.on(CreateBucketCommand).resolves({});
    s3Mock.on(PutBucketVersioningCommand).rejectsOnce(new Error('transient S3 error')).resolves({});

    const promise = orchestrator.createBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
      versioning: true,
    });
    await vi.runAllTimersAsync();
    await promise;

    expect(s3Mock.commandCalls(PutBucketVersioningCommand)).toHaveLength(2);
    vi.useRealTimers();
  });

  it('wraps an exhausted follow-up failure in BucketConfigurationError', async () => {
    vi.useFakeTimers();
    s3Mock.on(CreateBucketCommand).resolves({});
    s3Mock.on(PutBucketVersioningCommand).rejects(new Error('persistent S3 error'));

    const promise = orchestrator
      .createBucket(tenantId, {
        region: S3Region.UsEast1,
        bucketName: 'my-bucket',
        versioning: true,
      })
      .catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await promise;

    expect(err).toMatchObject({ name: 'BucketConfigurationError', bucketName: 'my-bucket' });
    expect(err).toBeInstanceOf(BucketConfigurationError);
    // 1 initial + 3 retries
    expect(s3Mock.commandCalls(PutBucketVersioningCommand)).toHaveLength(4);
    vi.useRealTimers();
  });
});

describe('deleteBucket', () => {
  beforeEach(stubS3Credentials);

  it('issues a DeleteBucketCommand against the tenant S3 gateway', async () => {
    s3Mock.on(DeleteBucketCommand).resolves({});

    await orchestrator.deleteBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'my-bucket',
    });

    const calls = s3Mock.commandCalls(DeleteBucketCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({ Bucket: 'my-bucket' });
  });

  it('resolves when the delete succeeds', async () => {
    s3Mock.on(DeleteBucketCommand).resolves({});

    await expect(
      orchestrator.deleteBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'my-bucket' }),
    ).resolves.toBeUndefined();
  });

  // s3DeleteBucket swallows NoSuchBucket, so an already-gone bucket is a success.
  it('treats a NoSuchBucket error as an idempotent success', async () => {
    const err = new Error('no such bucket');
    (err as Error & { name: string }).name = 'NoSuchBucket';
    s3Mock.on(DeleteBucketCommand).rejects(err);

    await expect(
      orchestrator.deleteBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'my-bucket' }),
    ).resolves.toBeUndefined();
  });

  // Surfaced as a domain error so delete-bucket can answer with a machine-readable
  // 409 (BUCKET_NOT_EMPTY) instead of the generic 500 from errorHandlerMiddleware.
  it('surfaces a BucketNotEmpty error as BucketNotEmptyError', async () => {
    const err = new Error('bucket not empty');
    (err as Error & { name: string }).name = 'BucketNotEmpty';
    s3Mock.on(DeleteBucketCommand).rejects(err);

    await expect(
      orchestrator.deleteBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'my-bucket' }),
    ).rejects.toBeInstanceOf(BucketNotEmptyError);
  });
});

const MEMBER_ID = 'user-1';

// Two buckets exist in the tenant; the gateway returns both whatever key
// signs, because every principal holds `s3:ListAllMyBuckets`.
function stubTenantListing() {
  stubS3Credentials();
  s3Mock.on(ListBucketsCommand).resolves({
    Buckets: [
      { Name: 'photos', CreationDate: new Date('2026-01-01T00:00:00Z') },
      { Name: 'backups', CreationDate: new Date('2026-01-02T00:00:00Z') },
    ],
  });
}

describe('listBuckets', () => {
  it('maps S3 gateway buckets to summaries without a per-bucket versioning read', async () => {
    stubS3Credentials();
    s3Mock.on(ListBucketsCommand).resolves({
      Buckets: [{ Name: 'bucket-a', CreationDate: new Date('2026-01-01T00:00:00Z') }],
    });
    // If this were consulted the result would carry `versioning`; the listing
    // must not call it at all.
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });

    const result = await orchestrator.listBuckets(tenantId);

    expect(s3Mock.commandCalls(GetBucketVersioningCommand)).toHaveLength(0);
    expect(result).toEqual([
      {
        bucketName: 'bucket-a',
        region: S3Region.UsEast1,
        createdAt: '2026-01-01T00:00:00.000Z',
        isPublic: false,
        encrypted: true,
      },
    ]);
  });

  // A bucket is served by one region, and the gateway says which. Taking the
  // network's own first region instead would misfile every bucket outside it.
  it('labels each bucket with the region the gateway reports for it', async () => {
    // No network serves two regions today. The orchestrator serves whatever
    // regions it is built with, so eu-west-1 stands in for a second one.
    const network = new FilOneOrchestrator({
      id: 'forge',
      regions: [S3Region.EuCentral3, S3Region.EuWest1],
      stage: 'test',
      api: { baseUrl: 'https://api.example.com', accessToken: 'partner-key' },
    });
    stubS3Credentials();
    s3Mock.on(ListBucketsCommand).resolves({
      Buckets: [
        {
          Name: 'central-bucket',
          CreationDate: new Date('2026-01-01T00:00:00Z'),
          BucketRegion: 'eu-central-3',
        },
        {
          Name: 'west-bucket',
          CreationDate: new Date('2026-01-02T00:00:00Z'),
          BucketRegion: 'eu-west-1',
        },
      ],
    });

    const result = await network.listBuckets(tenantId);

    expect(result.map((b) => [b.bucketName, b.region])).toStrictEqual([
      ['central-bucket', S3Region.EuCentral3],
      ['west-bucket', S3Region.EuWest1],
    ]);
  });

  it('refuses a listing whose label names a region the network does not serve', async () => {
    stubS3Credentials();
    s3Mock.on(ListBucketsCommand).resolves({
      Buckets: [
        {
          Name: 'stray',
          CreationDate: new Date('2026-01-01T00:00:00Z'),
          BucketRegion: 'eu-west-1',
        },
      ],
    });

    await expect(orchestrator.listBuckets(tenantId)).rejects.toThrow(/does not serve/);
  });
});

describe('listBuckets for a member', () => {
  const buildAccessResponse = (...bucketNames: string[]) => ({
    data: { buckets: bucketNames.map((name) => ({ name, actions: ['s3:ListBucket'] })) },
    error: undefined,
    response: { status: 200 },
  });

  it('returns only the buckets the access lookup lists for the member', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(buildAccessResponse('photos'));

    const result = await orchestrator.listBuckets(tenantId, MEMBER_ID);

    expect(result.map((b) => b.bucketName)).toStrictEqual(['photos']);
  });

  it('looks up access for the named member in the tenant', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(buildAccessResponse('photos'));

    await orchestrator.listBuckets(tenantId, MEMBER_ID);

    expect(mockGetPrincipalAccess).toHaveBeenCalledWith(
      expect.objectContaining({ path: { tenantId, principalId: MEMBER_ID } }),
    );
  });

  it('returns every tenant bucket without an access lookup when no member is named', async () => {
    stubTenantListing();

    // Tenant-wide callers omit the member and must keep seeing every bucket.
    const result = await orchestrator.listBuckets(tenantId);

    expect(result.map((b) => b.bucketName)).toStrictEqual(['photos', 'backups']);
    expect(mockGetPrincipalAccess).not.toHaveBeenCalled();
  });

  it('rejects when the access lookup fails', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(fail(400));

    // The caller's fan-out turns this into an unavailable region. Returning the
    // tenant listing here would hand the member every bucket name it holds.
    await expect(orchestrator.listBuckets(tenantId, MEMBER_ID)).rejects.toThrow(
      new Error(`Failed to resolve the access of "${MEMBER_ID}" for forge tenant ${tenantId}`),
    );
  });

  it('rejects as a transient failure when the storage system answers 503', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(fail(503));

    await expect(orchestrator.listBuckets(tenantId, MEMBER_ID)).rejects.toBeInstanceOf(
      PolicyPublishError,
    );
  });

  it('returns no buckets when the member can access none', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(buildAccessResponse());

    await expect(orchestrator.listBuckets(tenantId, MEMBER_ID)).resolves.toStrictEqual([]);
  });

  it('forwards the signal to the access lookup as well as S3', async () => {
    stubTenantListing();
    mockGetPrincipalAccess.mockReturnValue(buildAccessResponse('photos'));
    const signal = new AbortController().signal;

    await orchestrator.listBuckets(tenantId, MEMBER_ID, { signal });

    expect(mockGetPrincipalAccess).toHaveBeenCalledWith(expect.objectContaining({ signal }));
    // aws-sdk-client-mock types `args` as `[command]`, but the call carries the send options too.
    const [listCall] = s3Mock.commandCalls(ListBucketsCommand) as Array<{ args: unknown[] }>;
    expect(listCall.args[1]).toStrictEqual({ abortSignal: signal });
  });

  it('calls the access lookup before S3 answers the bucket listing', async () => {
    stubS3Credentials();
    let accessLookupCallsWhenS3Listed: number | undefined;
    s3Mock.on(ListBucketsCommand).callsFake(() => {
      accessLookupCallsWhenS3Listed = mockGetPrincipalAccess.mock.calls.length;
      return { Buckets: [{ Name: 'photos', CreationDate: new Date('2026-01-01T00:00:00Z') }] };
    });
    mockGetPrincipalAccess.mockReturnValue(buildAccessResponse('photos'));

    await orchestrator.listBuckets(tenantId, MEMBER_ID);

    expect(accessLookupCallsWhenS3Listed).toBe(1);
  });
});

describe('getBucket for a member', () => {
  const respondWithAccessibleBuckets = (...names: string[]) => ({
    data: { buckets: names.map((name) => ({ name, actions: ['s3:ListBucket'] })) },
    error: undefined,
    response: { status: 200 },
  });

  beforeEach(() => {
    stubS3Credentials();
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock.on(GetObjectLockConfigurationCommand).resolves({});
  });

  it('reports the region it was asked for, not the first the network serves', async () => {
    // The fixture network serves two regions and the bucket is in the second,
    // so a reader that fell back to the first would look right on every other
    // test here.
    const multiRegion = buildOrchestrator({ regions: [S3Region.UsEast1, S3Region.EuCentral3] });
    mockGetPrincipalAccess.mockReturnValue(respondWithAccessibleBuckets('bucket-a'));

    const bucket = await multiRegion.getBucket(
      tenantId,
      { region: S3Region.EuCentral3, bucketName: 'bucket-a' },
      MEMBER_ID,
    );

    expect(bucket?.region).toBe(S3Region.EuCentral3);
  });

  it("returns details when the Member's access includes the bucket", async () => {
    mockGetPrincipalAccess.mockReturnValue(respondWithAccessibleBuckets('bucket-a'));

    await expect(
      orchestrator.getBucket(
        tenantId,
        { region: S3Region.UsEast1, bucketName: 'bucket-a' },
        MEMBER_ID,
      ),
    ).resolves.toMatchObject({
      bucketName: 'bucket-a',
    });
  });

  it('looks up access for the named member', async () => {
    mockGetPrincipalAccess.mockReturnValue(respondWithAccessibleBuckets('bucket-a'));

    await orchestrator.getBucket(
      tenantId,
      { region: S3Region.UsEast1, bucketName: 'bucket-a' },
      MEMBER_ID,
    );

    expect(mockGetPrincipalAccess).toHaveBeenCalledWith(
      expect.objectContaining({ path: { tenantId, principalId: MEMBER_ID } }),
    );
  });

  it('forwards the signal to the access lookup', async () => {
    mockGetPrincipalAccess.mockReturnValue(respondWithAccessibleBuckets('bucket-a'));
    const signal = new AbortController().signal;

    await orchestrator.getBucket(
      tenantId,
      { region: S3Region.UsEast1, bucketName: 'bucket-a' },
      MEMBER_ID,
      { signal },
    );

    expect(mockGetPrincipalAccess).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  it("returns null without S3 reads when the Member's access omits the bucket", async () => {
    mockGetPrincipalAccess.mockReturnValue(respondWithAccessibleBuckets('other'));

    // The tenant's key would answer for the bucket, so the refusal comes from
    // the member's policies, and it reads exactly like a missing bucket.
    await expect(
      orchestrator.getBucket(
        tenantId,
        { region: S3Region.UsEast1, bucketName: 'bucket-a' },
        MEMBER_ID,
      ),
    ).resolves.toBeNull();
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it('reads unscoped when no member is named', async () => {
    await expect(
      orchestrator.getBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'bucket-a' }),
    ).resolves.toMatchObject({
      bucketName: 'bucket-a',
    });
    expect(mockGetPrincipalAccess).not.toHaveBeenCalled();
  });

  it('rejects rather than reading when the access lookup fails', async () => {
    mockGetPrincipalAccess.mockReturnValue(fail(400));

    await expect(
      orchestrator.getBucket(
        tenantId,
        { region: S3Region.UsEast1, bucketName: 'bucket-a' },
        MEMBER_ID,
      ),
    ).rejects.toThrow(
      new Error(`Failed to resolve the access of "${MEMBER_ID}" for forge tenant ${tenantId}`),
    );
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe('getBucket', () => {
  beforeEach(stubS3Credentials);

  const buildNoSuchBucketError = () =>
    new NoSuchBucket({ message: 'The specified bucket does not exist', $metadata: {} });

  it('does not call ListBuckets when both bucket reads succeed', async () => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock.on(GetObjectLockConfigurationCommand).resolves({});

    const result = await orchestrator.getBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'bucket-a',
    });

    // A tenant listing names every bucket in the tenant whether or not the
    // caller can open it, so the bucket-addressed reads settle existence.
    expect(result).toMatchObject({ bucketName: 'bucket-a', versioning: true });
    expect(s3Mock.commandCalls(ListBucketsCommand)).toHaveLength(0);
  });

  it('returns null when the versioning read says the bucket is not there', async () => {
    s3Mock.on(GetBucketVersioningCommand).rejects(buildNoSuchBucketError());
    s3Mock.on(GetObjectLockConfigurationCommand).resolves({});

    await expect(
      orchestrator.getBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'missing' }),
    ).resolves.toBeNull();
  });

  it('returns null when the object-lock read says the bucket is not there', async () => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock.on(GetObjectLockConfigurationCommand).rejects(buildNoSuchBucketError());

    await expect(
      orchestrator.getBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'missing' }),
    ).resolves.toBeNull();
  });

  const buildAccessDeniedError = () =>
    new S3ServiceException({
      name: 'AccessDenied',
      $fault: 'client',
      message: 'Access Denied',
      $metadata: { httpStatusCode: 403 },
    });

  it("returns null for another tenant's bucket, which the gateway answers AccessDenied", async () => {
    s3Mock.on(GetBucketVersioningCommand).rejects(buildAccessDeniedError());
    s3Mock.on(GetObjectLockConfigurationCommand).rejects(buildAccessDeniedError());

    await expect(
      orchestrator.getBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'someone-elses' }),
    ).resolves.toBeNull();
    expect(s3Mock.commandCalls(ListBucketsCommand)).toHaveLength(0);
  });

  it('keeps object lock off for a bucket that simply has no configuration', async () => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock
      .on(GetObjectLockConfigurationCommand)
      .rejects(
        Object.assign(new Error('no config'), { name: 'ObjectLockConfigurationNotFoundError' }),
      );

    await expect(
      orchestrator.getBucket(tenantId, { region: S3Region.UsEast1, bucketName: 'bucket-a' }),
    ).resolves.toMatchObject({
      objectLockEnabled: false,
    });
  });

  it('returns details including object-lock state', async () => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock.on(GetObjectLockConfigurationCommand).resolves({
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 7 } },
      },
    });

    const result = await orchestrator.getBucket(tenantId, {
      region: S3Region.UsEast1,
      bucketName: 'bucket-a',
    });

    // No createdAt: S3 carries no creation date for a single bucket.
    expect(result).toEqual({
      bucketName: 'bucket-a',
      region: S3Region.UsEast1,
      isPublic: false,
      versioning: true,
      encrypted: true,
      objectLockEnabled: true,
      defaultRetention: 'governance',
      retentionDuration: 7,
      retentionDurationType: 'd',
    });
  });
});

describe('issueAccessKey bound to a principal', () => {
  const principalKeyCreated = {
    accessKeyId: 'did:key:z6Mk',
    name: 'laptop',
    type: 'principal',
    principalId: ALICE,
    secretAccessKey: 'sk-secret',
    createdAt: '2026-09-16T12:00:00Z',
    expiresAt: null,
  };

  it('sends only name, principalId and expiresAt for a principal-bound key', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(principalKeyCreated, 201));

    await orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', principalId: ALICE });

    const { body } = mockCreateAccessKey.mock.calls[0]![0] as { body: Record<string, unknown> };
    expect(body).toStrictEqual({ name: 'laptop', principalId: ALICE, expiresAt: null });
  });

  it('returns the issued key with its principalId', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(principalKeyCreated, 201));

    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', principalId: ALICE }),
    ).resolves.toStrictEqual({
      type: 'principal',
      id: 'did:key:z6Mk',
      accessKeyId: 'did:key:z6Mk',
      accessKeySecret: 'sk-secret',
      createdAt: '2026-09-16T12:00:00Z',
      principalId: ALICE,
    });
  });

  it('omits principalId when the API answers a service key that carries a principal', async () => {
    mockCreateAccessKey.mockResolvedValue(ok({ ...principalKeyCreated, type: 'service' }, 201));

    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', permissions: ['read'] }),
    ).resolves.toStrictEqual({
      type: 'service',
      id: 'did:key:z6Mk',
      accessKeyId: 'did:key:z6Mk',
      accessKeySecret: 'sk-secret',
      createdAt: '2026-09-16T12:00:00Z',
    });
  });

  it('throws AccessKeyAlreadyExistsError when the API answers 409', async () => {
    mockCreateAccessKey.mockResolvedValueOnce(fail(409, 'name conflict'));
    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', principalId: ALICE }),
    ).rejects.toBeInstanceOf(AccessKeyAlreadyExistsError);
  });
});

describe('issueAccessKey 422 classification', () => {
  function failWith422(message: string, code: string) {
    return { data: undefined, error: { message, code }, response: { status: 422 } };
  }

  it('throws PrincipalNotFoundError on a 422 with code UnknownPrincipal, whatever the message', async () => {
    mockCreateAccessKey.mockResolvedValueOnce(failWith422('no such member', 'UnknownPrincipal'));
    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', principalId: ALICE }),
    ).rejects.toBeInstanceOf(PrincipalNotFoundError);
  });

  it('throws AccessKeyValidationError on a 422 with any other code', async () => {
    mockCreateAccessKey.mockResolvedValueOnce(
      failWith422(
        'a principal-bound access key takes no permissions or buckets',
        'PrincipalScopedAccessKey',
      ),
    );
    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'laptop', principalId: ALICE }),
    ).rejects.toBeInstanceOf(AccessKeyValidationError);
  });
});

describe('issueAccessKey with a mixed shape', () => {
  it.each([
    ['permissions', ['read']],
    ['granularPermissions', ['s3:GetObject']],
    ['buckets', ['photos']],
    ['bucketScope', 'all'],
  ])(
    'throws AccessKeyValidationError without calling the API when a principal-bound key also carries %s',
    async (field, value) => {
      mockCreateAccessKey.mockResolvedValue(
        ok(
          {
            accessKeyId: 'k',
            name: 'laptop',
            type: 'principal',
            principal: ALICE,
            secretAccessKey: 's',
            createdAt: 'now',
          },
          201,
        ),
      );
      const principalKeyWithServiceFields = {
        keyName: 'laptop',
        principalId: ALICE,
        [field]: value,
      };
      await expect(
        orchestrator.issueAccessKey(tenantId, principalKeyWithServiceFields),
      ).rejects.toBeInstanceOf(AccessKeyValidationError);
      expect(mockCreateAccessKey).not.toHaveBeenCalled();
    },
  );

  it('IssueAccessKeyOpts rejects permissions on a principal-bound key at compile time', () => {
    // @ts-expect-error a principal-bound key carries no permissions of its own
    const opts: IssueAccessKeyOpts = { keyName: 'k', principalId: ALICE, permissions: ['read'] };
    expect(opts).toBeDefined();
  });
});

describe('issueAccessKey', () => {
  const createdKey = {
    accessKeyId: 'AKIAFORGE',
    secretAccessKey: 'sk-secret',
    name: 'My Key',
    type: 'service',
    permissions: [],
    buckets: [],
    createdAt: '2026-03-10T00:00:00Z',
  };

  it('maps permissions to s3 actions and returns the credential with id = accessKeyId', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    const result = await orchestrator.issueAccessKey(tenantId, {
      keyName: 'My Key',
      permissions: ['read', 'write'],
    });

    expect(result).toEqual({
      type: 'service',
      id: 'AKIAFORGE',
      accessKeyId: 'AKIAFORGE',
      accessKeySecret: 'sk-secret',
      createdAt: '2026-03-10T00:00:00Z',
    });
    expect(mockCreateAccessKey).toHaveBeenCalledWith(
      expect.objectContaining({
        client: MOCK_CLIENT,
        path: { tenantId },
        body: expect.objectContaining({
          name: 'My Key',
          permissions: expect.arrayContaining([
            's3:ListAllMyBuckets',
            's3:GetObject',
            's3:ListBucket',
            's3:PutObject',
          ]),
          buckets: [],
          expiresAt: null,
        }),
        throwOnError: false,
      }),
    );
  });

  it('grants the multipart actions with read, write and list', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await orchestrator.issueAccessKey(tenantId, {
      keyName: 'My Key',
      permissions: ['read', 'write', 'list'],
    });

    const { permissions } = mockCreateAccessKey.mock.calls[0][0].body as { permissions: string[] };
    // Parity with FTH_BASE_PERMISSIONS (fth-orchestrator.ts): the console's
    // read/write/list promise multipart support, so service keys get it too.
    expect(permissions).toStrictEqual([
      's3:ListAllMyBuckets',
      's3:GetObject',
      's3:ListBucket',
      's3:ListMultipartUploadParts',
      's3:GetObjectTagging',
      's3:GetObjectAttributes',
      's3:GetBucketLocation',
      's3:GetBucketAcl',
      's3:GetBucketCORS',
      's3:GetBucketTagging',
      's3:GetEncryptionConfiguration',
      's3:PutObject',
      's3:AbortMultipartUpload',
      's3:PutObjectTagging',
      's3:ListBucketMultipartUploads',
    ]);
  });

  it('maps granular permissions and bucket scopes', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await orchestrator.issueAccessKey(tenantId, {
      keyName: 'My Key',
      permissions: ['delete', 'CreateBucket', 'DeleteBucket'],
      granularPermissions: ['GetObjectVersion', 'PutObjectRetention'],
      buckets: ['bucket-a'],
      expiresAt: '2027-01-01T00:00:00Z',
    });

    expect(mockCreateAccessKey).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          name: 'My Key',
          permissions: expect.arrayContaining([
            's3:DeleteObject',
            's3:CreateBucket',
            's3:DeleteBucket',
            's3:GetObjectVersion',
            's3:PutObjectRetention',
          ]),
          buckets: ['bucket-a'],
          expiresAt: '2027-01-01T00:00:00Z',
        }),
      }),
    );
  });

  it('sends a bare expiry date as the start of the next UTC day', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await orchestrator.issueAccessKey(tenantId, {
      keyName: 'My Key',
      permissions: ['read'],
      // The console's date picker sends a calendar date; the storage system
      // decodes the field as a timestamp.
      expiresAt: '2026-10-20',
    });

    const { body } = mockCreateAccessKey.mock.calls[0]![0] as { body: Record<string, unknown> };
    expect(body).toMatchObject({ expiresAt: '2026-10-21T00:00:00.000Z' });
  });

  it('refuses an impossible expiry date as a validation error without calling the storage system', async () => {
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await expect(
      orchestrator.issueAccessKey(tenantId, {
        keyName: 'My Key',
        permissions: ['read'],
        // Passes the schema's shape check; there is no 13th month.
        expiresAt: '2026-13-01',
      }),
    ).rejects.toBeInstanceOf(AccessKeyValidationError);

    expect(mockCreateAccessKey).not.toHaveBeenCalled();
  });

  it('sends the versioning and object-lock reads a key asks for, without a warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await orchestrator.issueAccessKey(tenantId, {
      keyName: 'My Key',
      permissions: ['GetBucketVersioning', 'GetBucketObjectLockConfiguration'],
    });

    const { permissions } = mockCreateAccessKey.mock.calls[0][0].body as { permissions: string[] };
    expect(permissions).toStrictEqual([
      's3:ListAllMyBuckets',
      's3:GetBucketVersioning',
      's3:GetBucketObjectLockConfiguration',
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('maps a 409 to AccessKeyAlreadyExistsError', async () => {
    mockCreateAccessKey.mockResolvedValue(fail(409, 'duplicate'));

    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] }),
    ).rejects.toBeInstanceOf(AccessKeyAlreadyExistsError);
  });

  describe('when the storage system reports a concurrent change', () => {
    function conflictWithCode(code: string) {
      return { data: undefined, error: { message: 'conflict', code }, response: { status: 409 } };
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns the key a retry creates after a ConcurrentChange', async () => {
      mockCreateAccessKey
        .mockResolvedValueOnce(conflictWithCode('ConcurrentChange'))
        .mockResolvedValueOnce(ok(createdKey, 201));

      const promise = orchestrator.issueAccessKey(tenantId, {
        keyName: 'My Key',
        permissions: ['read'],
      });
      await vi.runAllTimersAsync();

      await expect(promise).resolves.toMatchObject({
        accessKeyId: 'AKIAFORGE',
        accessKeySecret: 'sk-secret',
      });
    });

    it('throws AccessKeyConcurrentChangeError when every attempt gets ConcurrentChange', async () => {
      mockCreateAccessKey.mockResolvedValue(conflictWithCode('ConcurrentChange'));

      const promise = orchestrator
        .issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] })
        .catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      expect(await promise).toBeInstanceOf(AccessKeyConcurrentChangeError);
    });

    it('throws AccessKeyAlreadyExistsError on a 409 AccessKeyNameConflict', async () => {
      mockCreateAccessKey.mockResolvedValue(conflictWithCode('AccessKeyNameConflict'));

      await expect(
        orchestrator.issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] }),
      ).rejects.toBeInstanceOf(AccessKeyAlreadyExistsError);
    });
  });

  it('maps a 422 to AccessKeyValidationError with the upstream message', async () => {
    mockCreateAccessKey.mockResolvedValue(fail(422, 'Key name invalid'));

    const err: unknown = await orchestrator
      .issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessKeyValidationError);
    expect((err as Error).message).toBe('Key name invalid');
  });

  it('wraps other errors with context', async () => {
    mockCreateAccessKey.mockResolvedValue(fail(500, 'boom'));

    await expect(
      orchestrator.issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] }),
    ).rejects.toThrow(`Failed to create forge access key "My Key" for tenant ${tenantId}`);
  });

  it('never logs the secret', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockCreateAccessKey.mockResolvedValue(ok(createdKey, 201));

    await orchestrator.issueAccessKey(tenantId, { keyName: 'My Key', permissions: ['read'] });

    for (const call of logSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('sk-secret');
    }
  });
});

describe('findAccessKeyByName', () => {
  it('returns the matching key metadata', async () => {
    mockListAccessKeys.mockResolvedValue(
      ok({
        items: [
          {
            accessKeyId: 'AK1',
            name: 'other',
            type: 'service',
            createdAt: '2026-01-01T00:00:00Z',
            permissions: [],
          },
          {
            accessKeyId: 'AK2',
            name: 'target',
            type: 'service',
            createdAt: '2026-01-02T00:00:00Z',
            permissions: [],
          },
        ],
      }),
    );

    await expect(orchestrator.findAccessKeyByName(tenantId, 'target')).resolves.toEqual({
      id: 'AK2',
      accessKeyId: 'AK2',
      createdAt: '2026-01-02T00:00:00Z',
    });
  });

  it('returns undefined when no key matches', async () => {
    mockListAccessKeys.mockResolvedValue(ok({ items: [] }));

    await expect(orchestrator.findAccessKeyByName(tenantId, 'target')).resolves.toBeUndefined();
  });

  it('passes over a principal-bound key of the same name when no principal is given', async () => {
    // The Management API scopes names per kind and leaves list order unspecified,
    // so a service-key lookup must not pick up a principal-bound key of that name.
    mockListAccessKeys.mockResolvedValue(
      ok({
        items: [
          {
            accessKeyId: 'AK1',
            name: 'target',
            type: 'principal',
            principalId: USER_1,
            createdAt: '2026-01-01T00:00:00Z',
          },
          {
            accessKeyId: 'AK2',
            name: 'target',
            type: 'service',
            createdAt: '2026-01-02T00:00:00Z',
            permissions: [],
          },
        ],
      }),
    );

    await expect(orchestrator.findAccessKeyByName(tenantId, 'target')).resolves.toEqual({
      id: 'AK2',
      accessKeyId: 'AK2',
      createdAt: '2026-01-02T00:00:00Z',
    });
  });

  it("looks only among a principal's keys when given one", async () => {
    mockListAccessKeys.mockResolvedValue(ok({ items: [] }));

    await orchestrator.findAccessKeyByName(tenantId, 'target', USER_1);

    expect(mockListAccessKeys).toHaveBeenCalledWith(
      expect.objectContaining({ path: { tenantId }, query: { principalId: USER_1 } }),
    );
  });
});

describe('deleteAccessKey', () => {
  it('deletes via the SDK', async () => {
    mockDeleteAccessKey.mockResolvedValue(noContent());

    await orchestrator.deleteAccessKey(tenantId, 'AK1');

    expect(mockDeleteAccessKey).toHaveBeenCalledWith(
      expect.objectContaining({
        client: MOCK_CLIENT,
        path: { tenantId, accessKeyId: 'AK1' },
        throwOnError: false,
      }),
    );
  });

  it('treats a 404 as already deleted', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mockDeleteAccessKey.mockResolvedValue(fail(404, 'tenant gone'));

    await expect(orchestrator.deleteAccessKey(tenantId, 'AK1')).resolves.toBeUndefined();
  });

  it('wraps and rethrows other errors so callers keep the DDB row', async () => {
    mockDeleteAccessKey.mockResolvedValue(fail(500, 'boom'));

    await expect(orchestrator.deleteAccessKey(tenantId, 'AK1')).rejects.toThrow(
      `Failed to delete forge access key "AK1" for tenant ${tenantId}`,
    );
  });
});

describe('getTenantUsageMetrics', () => {
  it('maps the default 1d interval to a 24h window and maps both series', async () => {
    mockGetTenantMetrics.mockResolvedValue(
      ok({
        storage: {
          samples: [{ timestamp: '2026-01-01T01:00:00Z', bytesUsed: 100, objectCount: 3 }],
        },
        egress: { samples: [{ timestamp: '2026-01-01T01:00:00Z', bytesEgressed: 55 }] },
        ingress: { samples: [{ timestamp: '2026-01-01T01:00:00Z', bytesIngested: 77 }] },
      }),
    );

    const result = await orchestrator.getTenantUsageMetrics(tenantId, {
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-08T00:00:00Z',
    });

    expect(mockGetTenantMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        client: MOCK_CLIENT,
        path: { tenantId },
        query: { from: '2026-01-01T00:00:00Z', to: '2026-01-08T00:00:00Z', window: '24h' },
        throwOnError: false,
      }),
    );
    expect(result).toEqual({
      storage: [{ timestamp: '2026-01-01T01:00:00.000Z', bytesUsed: 100, objectCount: 3 }],
      egress: [{ timestamp: '2026-01-01T01:00:00.000Z', bytesUsed: 55 }],
    });
  });

  const windowCases: Record<string, string> = {
    '1h': '1h',
    '24h': '24h',
    '1d': '24h',
    '30d': '720h',
  };

  for (const [interval, window] of Object.entries(windowCases)) {
    it(`maps interval "${interval}" to window "${window}"`, async () => {
      mockGetTenantMetrics.mockResolvedValue(ok(emptyMetrics));

      await orchestrator.getTenantUsageMetrics(tenantId, {
        from: '2026-01-01T00:00:00Z',
        to: '2026-02-01T00:00:00Z',
        interval,
      });

      expect(mockGetTenantMetrics).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ window }) }),
      );
    });
  }
});

describe('getTenantInfo', () => {
  it('maps the tenant record to the quota snapshot', async () => {
    mockGetTenant.mockResolvedValue(
      ok({
        tenantId,
        status: 'active',
        bucketCount: 3,
        bucketLimit: 100,
        accessKeyCount: 5,
        accessKeyLimit: 300,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );

    await expect(orchestrator.getTenantInfo(tenantId)).resolves.toEqual({
      bucketCount: 3,
      bucketLimit: 100,
      keyCount: 5,
      accessKeyLimit: 300,
      status: 'active',
    });
  });
});

describe('getBucketUsageMetrics', () => {
  it('returns mapped storage samples without a client-side ownership pre-check', async () => {
    mockGetBucketMetrics.mockResolvedValue(
      ok({
        storage: {
          samples: [{ timestamp: '2026-01-01T01:00:00Z', bytesUsed: 42, objectCount: 2 }],
        },
        egress: { samples: [] },
        ingress: { samples: [] },
      }),
    );

    const result = await orchestrator.getBucketUsageMetrics(tenantId, 'bucket-a', {
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-02T00:00:00Z',
      interval: '1h',
    });

    expect(result).toEqual([
      { timestamp: '2026-01-01T01:00:00.000Z', bytesUsed: 42, objectCount: 2 },
    ]);
    expect(mockGetBucketMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        client: MOCK_CLIENT,
        path: { tenantId, bucketName: 'bucket-a' },
        query: { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', window: '1h' },
        throwOnError: false,
      }),
    );
    // Ownership is enforced upstream (404), so no S3 listing happens here.
    expect(s3Mock.commandCalls(ListBucketsCommand)).toHaveLength(0);
  });

  it('maps an upstream 404 to BucketNotFoundError', async () => {
    mockGetBucketMetrics.mockResolvedValue(fail(404, 'bucket not owned'));

    await expect(
      orchestrator.getBucketUsageMetrics(tenantId, 'bucket-a', {
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-02T00:00:00Z',
      }),
    ).rejects.toBeInstanceOf(BucketNotFoundError);
  });

  it('returns an empty array for an owned bucket with no series yet', async () => {
    mockGetBucketMetrics.mockResolvedValue(ok(emptyMetrics));

    await expect(
      orchestrator.getBucketUsageMetrics(tenantId, 'bucket-a', {
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-02T00:00:00Z',
      }),
    ).resolves.toEqual([]);
  });

  it('wraps non-404 errors with context', async () => {
    mockGetBucketMetrics.mockResolvedValue(fail(500, 'boom'));

    await expect(
      orchestrator.getBucketUsageMetrics(tenantId, 'bucket-a', {
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-02T00:00:00Z',
      }),
    ).rejects.toThrow('Failed to fetch usage metrics for bucket "bucket-a"');
  });
});

describe('signal forwarding', () => {
  // The caller's deadline. Never aborted here: these tests check it is forwarded,
  // not what happens when it fires.
  const signal = new AbortController().signal;
  const range = { from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' };

  // aws-sdk-client-mock types `args` as the one-element `[command]` tuple,
  // but the recorded sinon call carries every argument `send` received.
  function sendOptionsOf(calls: Array<{ args: unknown[] }>): unknown {
    return calls[0].args[1];
  }

  beforeEach(stubS3Credentials);

  // Each case names the Management API mocks the method must reach; the test
  // checks every one of them received the caller's signal in its options.
  const managementCases: Array<{
    name: string;
    run: (requestOptions: OrchestratorRequestOptions) => Promise<unknown>;
    mocks: Array<{ mock: { calls: unknown[][] } }>;
  }> = [
    {
      name: 'updateTenantStatus',
      run: (requestOptions) => {
        mockSetStatus.mockResolvedValue(noContent());
        return orchestrator.updateTenantStatus(tenantId, 'active', requestOptions);
      },
      mocks: [mockSetStatus],
    },
    {
      name: 'deleteTenant',
      run: (requestOptions) => {
        mockSetStatus.mockResolvedValue(noContent());
        mockDeleteTenant.mockResolvedValue(noContent());
        return orchestrator.deleteTenant(tenantId, requestOptions);
      },
      mocks: [mockSetStatus, mockDeleteTenant],
    },
    {
      name: 'getTenantStatus',
      run: (requestOptions) => {
        mockGetTenant.mockResolvedValue(ok({ status: 'active' }));
        return orchestrator.getTenantStatus(tenantId, requestOptions);
      },
      mocks: [mockGetTenant],
    },
    {
      name: 'issueAccessKey',
      run: (requestOptions) => {
        mockCreateAccessKey.mockResolvedValue(
          ok(
            {
              accessKeyId: 'AK',
              type: 'service',
              secretAccessKey: 'SK',
              createdAt: '2026-01-01T00:00:00Z',
            },
            201,
          ),
        );
        return orchestrator.issueAccessKey(
          tenantId,
          { keyName: 'k', permissions: ['read'] },
          requestOptions,
        );
      },
      mocks: [mockCreateAccessKey],
    },
    {
      name: 'findAccessKeyByName',
      run: (requestOptions) => {
        mockListAccessKeys.mockResolvedValue(ok({ items: [] }));
        return orchestrator.findAccessKeyByName(tenantId, 'k', undefined, requestOptions);
      },
      mocks: [mockListAccessKeys],
    },
    {
      name: 'deleteAccessKey',
      run: (requestOptions) => {
        mockDeleteAccessKey.mockResolvedValue(noContent());
        return orchestrator.deleteAccessKey(tenantId, 'AK', requestOptions);
      },
      mocks: [mockDeleteAccessKey],
    },
    {
      name: 'getTenantUsageMetrics',
      run: (requestOptions) => {
        mockGetTenantMetrics.mockResolvedValue(ok(emptyMetrics));
        return orchestrator.getTenantUsageMetrics(tenantId, range, requestOptions);
      },
      mocks: [mockGetTenantMetrics],
    },
    {
      name: 'getTenantInfo',
      run: (requestOptions) => {
        mockGetTenant.mockResolvedValue(ok({ status: 'active' }));
        return orchestrator.getTenantInfo(tenantId, requestOptions);
      },
      mocks: [mockGetTenant],
    },
    {
      name: 'getBucketUsageMetrics',
      run: (requestOptions) => {
        mockGetBucketMetrics.mockResolvedValue(ok(emptyMetrics));
        return orchestrator.getBucketUsageMetrics(tenantId, 'b', range, requestOptions);
      },
      mocks: [mockGetBucketMetrics],
    },
  ];

  for (const { name, run, mocks } of managementCases) {
    it(`${name} passes the caller's signal to every Management API call`, async () => {
      await run({ signal });

      const firstArgs = mocks.map((m) => m.mock.calls[0]?.[0]);
      expect(firstArgs).toEqual(mocks.map(() => expect.objectContaining({ signal })));
    });
  }

  it('getS3ClientContext forwards the signal to the SSM credential read', async () => {
    await orchestrator.getS3ClientContext(tenantId, S3Region.UsEast1, { signal });

    expect(sendOptionsOf(ssmMock.commandCalls(GetParameterCommand))).toEqual({
      abortSignal: signal,
    });
  });

  it('listBuckets forwards the signal to S3 ListBuckets', async () => {
    s3Mock.on(ListBucketsCommand).resolves({ Buckets: [] });

    await orchestrator.listBuckets(tenantId, undefined, { signal });

    expect(sendOptionsOf(s3Mock.commandCalls(ListBucketsCommand))).toEqual({
      abortSignal: signal,
    });
  });

  it('deleteBucket forwards the signal to S3 DeleteBucket', async () => {
    s3Mock.on(DeleteBucketCommand).resolves({});

    await orchestrator.deleteBucket(
      tenantId,
      { region: S3Region.UsEast1, bucketName: 'b' },
      { signal },
    );

    expect(sendOptionsOf(s3Mock.commandCalls(DeleteBucketCommand))).toEqual({
      abortSignal: signal,
    });
  });

  it('getBucket forwards the signal to both per-bucket reads', async () => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: 'Enabled' });
    s3Mock.on(GetObjectLockConfigurationCommand).resolves({});

    await orchestrator.getBucket(
      tenantId,
      { region: S3Region.UsEast1, bucketName: 'b' },
      undefined,
      { signal },
    );

    const sent = [
      sendOptionsOf(s3Mock.commandCalls(GetBucketVersioningCommand)),
      sendOptionsOf(s3Mock.commandCalls(GetObjectLockConfigurationCommand)),
    ];
    expect(sent).toEqual([{ abortSignal: signal }, { abortSignal: signal }]);
  });

  it('createBucket forwards the signal to CreateBucket and both configuration calls', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    s3Mock.on(PutBucketVersioningCommand).resolves({});
    s3Mock.on(PutObjectLockConfigurationCommand).resolves({});

    await orchestrator.createBucket(
      tenantId,
      {
        region: S3Region.UsEast1,
        bucketName: 'b',
        versioning: true,
        lock: true,
        retention: { enabled: true, mode: 'governance', duration: 1, durationType: 'd' },
      },
      { signal },
    );

    const sent = [
      sendOptionsOf(s3Mock.commandCalls(CreateBucketCommand)),
      sendOptionsOf(s3Mock.commandCalls(PutBucketVersioningCommand)),
      sendOptionsOf(s3Mock.commandCalls(PutObjectLockConfigurationCommand)),
    ];
    expect(sent).toEqual([
      { abortSignal: signal },
      { abortSignal: signal },
      { abortSignal: signal },
    ]);
  });
});
