import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { sstResourceMock } from '../test/sst-resource-mock.ts';
import {
  IAM_REGION,
  SERVICE_KEYS_REGION,
  ddbMock,
  getAuditEvents,
} from '../test/bucket-policy-fixture.ts';
import { policyOf, statement } from '../test/policy-statements.ts';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('sst', () => sstResourceMock());

const mockEnsureTenantReady = vi.fn();
const mockCreateBucket = vi.fn();
const mockGetOrchestratorForRegion = vi.fn();

const legacyOrchestrator = {
  id: 'aurora',
  region: SERVICE_KEYS_REGION,
  ensureTenantReady: (...args: unknown[]) => mockEnsureTenantReady(...args),
  createBucket: (...args: unknown[]) => mockCreateBucket(...args),
};

// One region serves the `iam` model in these tests, so the roster policy the
// create carries can be asserted; no production region serves iam yet.
const iamOrchestrator = {
  ...legacyOrchestrator,
  id: 'forge',
  region: IAM_REGION,
  ...delegateIamMethods(new FakeIamOrchestrator()),
};

vi.mock('../lib/service-orchestrator-registry.ts', () => ({
  getOrchestratorForRegion: (region: string) => {
    mockGetOrchestratorForRegion(region);
    return region === IAM_REGION ? iamOrchestrator : legacyOrchestrator;
  },
}));

const mockIsOrgDeleting = vi.fn(
  async (_orgId: string, _options?: { consistent?: boolean }) => false,
);

vi.mock('../lib/org-profile.ts', async () => ({
  ...(await vi.importActual<typeof import('../lib/org-profile.ts')>('../lib/org-profile.ts')),
  isOrgDeleting: (...args: Parameters<typeof mockIsOrgDeleting>) => mockIsOrgDeleting(...args),
}));

import { baseHandler } from './create-bucket.ts';
import {
  BucketAlreadyExistsError,
  BucketConfigurationError,
  BucketPolicyWriteError,
  PolicyPublishError,
  PolicyValidationError,
} from '../lib/errors.ts';
import { buildEvent } from '../test/lambda-test-utilities.ts';
import { CREATOR_ACTIONS, S3_REGION, S3Region } from '@filone/shared';
import { delegateIamMethods, FakeIamOrchestrator } from '../test/fake-iam-orchestrator.ts';

const USER_1 = '00000000-0000-0000-0000-000000000001';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const USER_INFO = { userId: USER_1, orgId: 'org-1' };

const parseResponseBody = (result: { body?: string }) => JSON.parse(result.body ?? '{}');

/** A failure at the first policy write, wrapped as the orchestrator raises it. */
function policyWriteFailure(cause: unknown) {
  return new BucketPolicyWriteError('my-bucket', { cause });
}

function validBody() {
  return JSON.stringify({ bucketName: 'my-bucket', region: S3_REGION });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('create-bucket baseHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ddbMock.reset();
    ddbMock.on(PutItemCommand).resolves({});
    mockEnsureTenantReady.mockResolvedValue('aurora-t-1');
    mockIsOrgDeleting.mockResolvedValue(false);
  });

  it('410s without creating a bucket when the org is being deleted', async () => {
    mockIsOrgDeleting.mockResolvedValue(true);

    const result = await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

    expect(result.statusCode).toBe(410);
    expect(mockEnsureTenantReady).not.toHaveBeenCalled();
    expect(mockCreateBucket).not.toHaveBeenCalled();
  });

  it('reads the fence consistently', async () => {
    await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

    expect(mockIsOrgDeleting).toHaveBeenCalledWith('org-1', { consistent: true });
  });

  it('returns 201 and calls orchestrator.createBucket on success', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(201);
    expect(mockCreateBucket).toHaveBeenCalledWith('aurora-t-1', {
      region: SERVICE_KEYS_REGION,
      bucketName: 'my-bucket',
      versioning: false,
      lock: false,
      retention: undefined,
    });
  });

  it('drives tenant setup via ensureTenantReady before creating the bucket', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    await baseHandler(event);

    expect(mockEnsureTenantReady).toHaveBeenCalledWith('org-1');
  });

  it('returns 503 with a retry message when tenant setup fails', async () => {
    mockEnsureTenantReady.mockResolvedValue(null);

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(503);
    const body = JSON.parse(result.body as string);
    expect(body.message).toMatch(/setting up the region for you/i);
    expect(mockCreateBucket).not.toHaveBeenCalled();
  });

  it('throws when the orchestrator fails', async () => {
    mockCreateBucket.mockRejectedValue(new Error('Aurora API error'));

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });

    await expect(baseHandler(event)).rejects.toThrow('Aurora API error');
  });

  it('returns 409 when the bucket already exists', async () => {
    mockCreateBucket.mockRejectedValue(new BucketAlreadyExistsError('my-bucket'));

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(409);
  });

  it('answers 500 with advice to delete and recreate the bucket when configuration fails after create', async () => {
    mockCreateBucket.mockRejectedValue(new BucketConfigurationError('my-bucket'));

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    const result = await baseHandler(event);

    // Not the generic errorHandlerMiddleware message: the caller gets steps they can take.
    expect({ ...result, body: parseResponseBody(result) }).toMatchObject({
      statusCode: 500,
      body: {
        message:
          'Bucket "my-bucket" was created, but its versioning or object lock settings could not be applied. ' +
          'Delete it on the Buckets page, or ask the organization Owner or Admin to delete it, then create a new bucket with a different name. ' +
          'If this keeps happening, contact support@filone.com.',
        code: 'BUCKET_CONFIGURATION_FAILED',
      },
    });
  });

  it('passes versioning, lock, and retention to orchestrator.createBucket', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    const event = buildEvent({
      body: JSON.stringify({
        bucketName: 'my-bucket',
        region: S3_REGION,
        versioning: true,
        lock: true,
        retention: { enabled: true, mode: 'governance', duration: 30, durationType: 'd' },
      }),
      userInfo: USER_INFO,
    });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(201);
    expect(mockCreateBucket).toHaveBeenCalledWith('aurora-t-1', {
      region: SERVICE_KEYS_REGION,
      bucketName: 'my-bucket',
      versioning: true,
      lock: true,
      retention: { enabled: true, mode: 'governance', duration: 30, durationType: 'd' },
    });
  });

  it('defaults versioning and lock to false when not provided', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    const event = buildEvent({ body: validBody(), userInfo: USER_INFO });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(201);
    expect(mockCreateBucket).toHaveBeenCalledWith('aurora-t-1', {
      region: SERVICE_KEYS_REGION,
      bucketName: 'my-bucket',
      versioning: false,
      lock: false,
      retention: undefined,
    });
  });

  it('returns 400 when lock is true but versioning is false', async () => {
    const event = buildEvent({
      body: JSON.stringify({ bucketName: 'my-bucket', region: S3_REGION, lock: true }),
      userInfo: USER_INFO,
    });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body as string);
    expect(body.message).toContain('Versioning must be enabled');
    expect(mockCreateBucket).not.toHaveBeenCalled();
  });

  it('returns 400 when retention is provided without lock', async () => {
    const event = buildEvent({
      body: JSON.stringify({
        bucketName: 'my-bucket',
        region: S3_REGION,
        versioning: true,
        retention: { enabled: true, mode: 'governance', duration: 30, durationType: 'd' },
      }),
      userInfo: USER_INFO,
    });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body as string);
    expect(body.message).toContain('Object Lock must be enabled');
    expect(mockCreateBucket).not.toHaveBeenCalled();
  });

  it('selects the orchestrator using the region from the request body', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    const event = buildEvent({
      body: JSON.stringify({ bucketName: 'my-bucket', region: S3Region.UsEast1 }),
      userInfo: USER_INFO,
    });
    await baseHandler(event);

    expect(mockGetOrchestratorForRegion).toHaveBeenCalledWith(S3Region.UsEast1);
  });

  it('returns 400 when region is unsupported', async () => {
    const event = buildEvent({
      body: JSON.stringify({ bucketName: 'my-bucket', region: 'us-west-2' }),
      userInfo: USER_INFO,
    });
    const result = await baseHandler(event);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body as string);
    expect(body.message).toContain('Unsupported region');
    expect(mockCreateBucket).not.toHaveBeenCalled();
  });

  it('accepts us-east-1 in production for any user (soft-launched region)', async () => {
    const previous = process.env.FILONE_STAGE;
    process.env.FILONE_STAGE = 'production';
    mockCreateBucket.mockResolvedValue(undefined);
    try {
      const event = buildEvent({
        body: JSON.stringify({ bucketName: 'my-bucket', region: S3Region.UsEast1 }),
        userInfo: USER_INFO,
      });
      await baseHandler(event);

      expect(mockGetOrchestratorForRegion).toHaveBeenCalledWith(S3Region.UsEast1);
    } finally {
      process.env.FILONE_STAGE = previous;
    }
  });

  describe('on a region serving the iam access model', () => {
    const buildIamRegionBody = () =>
      JSON.stringify({ bucketName: 'my-bucket', region: IAM_REGION });
    const findAuditEvent = (phase: string) =>
      getAuditEvents().find((e) => e.type === 'bucket_policy.created' && e.phase === phase);

    beforeEach(() => {
      mockCreateBucket.mockResolvedValue(undefined);
    });

    it('passes a policy naming only the creator to createBucket', async () => {
      const result = await baseHandler(
        buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }),
      );

      expect(result.statusCode).toBe(201);
      expect(mockCreateBucket.mock.calls[0]![1].policy).toStrictEqual(
        policyOf({
          Sid: 'creator',
          ...statement('my-bucket', 'Allow', [USER_1], CREATOR_ACTIONS),
        }),
      );
    });

    it('records a bucket_policy.created intent with trigger bucket_created, region and bucket name', async () => {
      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }));

      expect(findAuditEvent('intent')).toMatchObject({
        type: 'bucket_policy.created',
        details: { region: IAM_REGION, bucketName: 'my-bucket', trigger: 'bucket_created' },
      });
    });

    it('completes the policy write as succeeded with the statement count', async () => {
      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }));

      expect(findAuditEvent('completion')).toMatchObject({
        type: 'bucket_policy.created',
        outcome: 'succeeded',
        details: { statements: 1 },
      });
    });

    it('answers 500 with the configuration message when bucket configuration fails', async () => {
      const err = new BucketConfigurationError('my-bucket');
      mockCreateBucket.mockRejectedValue(err);

      const result = await baseHandler(
        buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }),
      );

      expect({ ...result, body: parseResponseBody(result) }).toMatchObject({
        statusCode: 500,
        body: { message: err.message },
      });
    });

    it('records the policy write as succeeded when configuration fails after it', async () => {
      mockCreateBucket.mockRejectedValue(new BucketConfigurationError('my-bucket'));

      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }));

      expect(findAuditEvent('completion')).toMatchObject({
        type: 'bucket_policy.created',
        outcome: 'succeeded',
        details: { statements: 1 },
      });
    });

    it('answers 400 when the storage system refuses the policy written after the create', async () => {
      mockCreateBucket.mockRejectedValue(
        policyWriteFailure(new PolicyValidationError('unknown principal')),
      );

      const result = await baseHandler(
        buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }),
      );

      expect({ ...result, body: parseResponseBody(result) }).toMatchObject({
        statusCode: 400,
        body: { message: 'unknown principal' },
      });
    });

    it('records the policy write as failed when the storage system refuses the policy', async () => {
      mockCreateBucket.mockRejectedValue(
        policyWriteFailure(new PolicyValidationError('unknown principal')),
      );

      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO }));

      expect(findAuditEvent('completion')).toMatchObject({
        type: 'bucket_policy.created',
        outcome: 'failed',
      });
    });

    it('rethrows a PolicyPublishError from the policy write', async () => {
      mockCreateBucket.mockRejectedValue(policyWriteFailure(new PolicyPublishError()));

      // errorHandlerMiddleware renders what baseHandler throws as a 500.
      await expect(
        baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO })),
      ).rejects.toBeInstanceOf(PolicyPublishError);
    });

    it('leaves the policy write open when the create times out', async () => {
      mockCreateBucket.mockRejectedValue(
        Object.assign(new Error('any timeout'), { name: 'TimeoutError' }),
      );

      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(findAuditEvent('intent')).toMatchObject({ type: 'bucket_policy.created' });
      expect(findAuditEvent('completion')).toBeUndefined();
    });

    it('leaves the policy write open when the policy write itself times out', async () => {
      mockCreateBucket.mockRejectedValue(
        policyWriteFailure(Object.assign(new Error('any timeout'), { name: 'TimeoutError' })),
      );

      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(findAuditEvent('completion')).toBeUndefined();
      expect(
        getAuditEvents().find((e) => e.type === 'bucket.created' && e.phase === 'completion'),
      ).toMatchObject({ outcome: 'succeeded' });
    });

    it('records the policy write as failed when it cannot be published', async () => {
      mockCreateBucket.mockRejectedValue(policyWriteFailure(new PolicyPublishError()));

      await baseHandler(buildEvent({ body: buildIamRegionBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(findAuditEvent('completion')).toMatchObject({
        type: 'bucket_policy.created',
        outcome: 'failed',
      });
    });
  });

  it('passes no policy to createBucket on a service-keys region', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

    expect(mockCreateBucket.mock.calls[0]![1]).not.toHaveProperty('policy');
  });

  it('writes no bucket policy event on a service-keys region', async () => {
    mockCreateBucket.mockResolvedValue(undefined);

    await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

    expect(getAuditEvents().map((e) => e.type)).not.toContain('bucket_policy.created');
  });

  describe('bucket.created audit', () => {
    const findBucketEvent = (phase: string) =>
      getAuditEvents().find((e) => e.type === 'bucket.created' && e.phase === phase);

    it('records a bucket.created intent naming the region and bucket before the create', async () => {
      // Read inside the mock, so the assertion below sees the intent as it was
      // when the storage call began. An assertion inside the mock would throw
      // into the handler, which rethrows it without its message.
      let intentAtCreate: ReturnType<typeof findBucketEvent>;
      mockCreateBucket.mockImplementation(async () => {
        intentAtCreate = findBucketEvent('intent');
      });

      await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

      expect(intentAtCreate).toMatchObject({
        actor: { kind: 'user', id: USER_1 },
        orgId: 'org-1',
        subject: `bucket:${S3_REGION}/my-bucket`,
        details: { region: S3_REGION, bucketName: 'my-bucket' },
      });
    });

    it('completes the bucket.created as succeeded when the create goes through', async () => {
      mockCreateBucket.mockResolvedValue(undefined);

      await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

      expect(findBucketEvent('completion')).toMatchObject({ outcome: 'succeeded' });
    });

    // Each of these fails after the storage system created the bucket, so the
    // bucket exists and the event says so.
    it.each([
      ['its configuration fails', new BucketConfigurationError('my-bucket')],
      ['its policy is refused', policyWriteFailure(new PolicyValidationError('unknown principal'))],
      // An error the policy classes do not name, such as a 403 from the gateway.
      ['its policy write fails any other way', policyWriteFailure(new Error('AccessDenied'))],
    ])('completes the bucket.created as succeeded when %s', async (_case, err) => {
      mockCreateBucket.mockRejectedValue(err);

      await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(findBucketEvent('completion')).toMatchObject({ outcome: 'succeeded' });
    });

    it.each([
      ['the name is taken', new BucketAlreadyExistsError('my-bucket')],
      ['the storage system fails', new Error('S3 gateway unavailable')],
    ])('completes the bucket.created as failed when %s', async (_case, err) => {
      mockCreateBucket.mockRejectedValue(err);

      await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(findBucketEvent('completion')).toMatchObject({ outcome: 'failed' });
    });

    // A timeout may or may not have created the bucket, so neither outcome is
    // recorded and the intent stays open.
    it.each([
      [
        'the storage call times out',
        Object.assign(new Error('any timeout'), { name: 'TimeoutError' }),
      ],
      [
        'the storage call is aborted',
        Object.assign(new Error('any abort'), { name: 'AbortError' }),
      ],
    ])('leaves the bucket.created open when %s', async (_case, err) => {
      mockCreateBucket.mockRejectedValue(err);

      await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO })).catch(
        () => undefined,
      );

      expect(getAuditEvents().filter((e) => e.phase === 'completion')).toStrictEqual([]);
    });

    it('creates the bucket even when the audit log cannot be written', async () => {
      ddbMock.on(PutItemCommand).rejects(new Error('audit table unavailable'));
      mockCreateBucket.mockResolvedValue(undefined);

      const result = await baseHandler(buildEvent({ body: validBody(), userInfo: USER_INFO }));

      expect(result).toMatchObject({ statusCode: 201 });
    });
  });
});
