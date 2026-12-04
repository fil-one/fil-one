import type { S3Region } from '@filone/shared';

export class BucketAlreadyExistsError extends Error {
  constructor(bucketName: string, options?: ErrorOptions) {
    super(`Bucket "${bucketName}" already exists`, options);
    this.name = 'BucketAlreadyExistsError';
  }
}

// Thrown when a bucket cannot be deleted because it still holds objects or object
// versions. Every transport translates its own flavour of this failure (S3
// `BucketNotEmpty`, Aurora Portal 409) into this one error so handlers can return a
// single machine-readable 409 the frontend acts on.
export class BucketNotEmptyError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options?: ErrorOptions) {
    super(`Bucket "${bucketName}" is not empty`, options);
    this.name = 'BucketNotEmptyError';
    this.bucketName = bucketName;
  }
}

// Thrown when a bucket is created successfully but a follow-up configuration
// step (versioning / object-lock / default retention) fails. These steps are
// non-atomic with the create, so on this error the bucket already exists and a
// naive retry will hit BucketAlreadyExistsError (409). The message is user-facing
// (the console shows it as is), so it names only steps a user can take: no access
// key can be granted the S3 configuration actions, so it cannot point at the S3 API.
// Every role that can create a bucket must be able to follow it, and a Member can
// create a bucket but not delete one, so it also offers asking an Owner or Admin.
// Aurora keeps a deleted bucket's name reserved, so it asks for a new name rather
// than recreating the same bucket.
export class BucketConfigurationError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options?: ErrorOptions) {
    super(
      `Bucket "${bucketName}" was created, but its versioning or object lock settings could not be applied. ` +
        `Delete it on the Buckets page, or ask the organization Owner or Admin to delete it, then create a new bucket with a different name. ` +
        `If this keeps happening, contact support@filone.com.`,
      options,
    );
    this.name = 'BucketConfigurationError';
    this.bucketName = bucketName;
  }
}

// The bucket was created, and the first policy written after it failed. The
// policy write's own error is the cause. Wrapped so a caller can tell the bucket
// exists whatever that error was: the write can fail in more ways than the
// policy errors below name (a 403, a NoSuchBucket read right after the create,
// a response missing its ETag).
export class BucketPolicyWriteError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options: ErrorOptions & { cause: unknown }) {
    super(`Bucket "${bucketName}" was created, but its first policy could not be written`, options);
    this.name = 'BucketPolicyWriteError';
    this.bucketName = bucketName;
  }
}

// Thrown by data-plane reads (e.g. getBucketUsageMetrics) when the bucket is not
// found or is not owned by the tenant. The ownership check is tenant-scoped, so a
// bucket belonging to another tenant surfaces as not-found rather than leaking its
// existence. Handlers catch this to return a 404.
export class BucketNotFoundError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options?: ErrorOptions) {
    super(`Bucket "${bucketName}" not found`, options);
    this.name = 'BucketNotFoundError';
    this.bucketName = bucketName;
  }
}

export class AccessKeyAlreadyExistsError extends Error {
  constructor(options?: ErrorOptions) {
    super('An access key with this name already exists', options);
    this.name = 'AccessKeyAlreadyExistsError';
  }
}

// The storage system answered ConcurrentChange to every attempt: another write
// to the tenant's keys kept getting in the way. Each attempt was rolled back,
// so nothing was created, and the caller may send the same request again.
export class AccessKeyConcurrentChangeError extends Error {
  constructor(options?: ErrorOptions) {
    super('Another change to the access keys was in progress', options);
    this.name = 'AccessKeyConcurrentChangeError';
  }
}

export class AccessKeyValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AccessKeyValidationError';
  }
}

export class UnknownAccessKeyRegionError extends Error {
  constructor(region: string, options?: ErrorOptions) {
    super(`Access key stored against region "${region}", which is not a region we serve`, options);
    this.name = 'UnknownAccessKeyRegionError';
  }
}

export class NotImplementedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NotImplementedError';
  }
}

// Thrown when ensuring a trial entitlement fails for a transient/infrastructure
// reason (DynamoDB or Stripe unavailable) rather than because the user is not
// entitled. Callers should let this propagate so the error-handler returns a 5xx
// (retryable) instead of masking it as a 403 "subscription inactive".
export class TrialEntitlementError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TrialEntitlementError';
  }
}

// ── Bucket policies and principals (`iam` access model) ──────────────────

// The bucket exists and has no policy. Its own class rather than a null from
// every caller because the write path needs it too: a DELETE of a policy that
// is not there is this, and a bucket that is not there is BucketNotFoundError.
export class PolicyNotFoundError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options?: ErrorOptions) {
    super(`Bucket "${bucketName}" has no policy`, options);
    this.name = 'PolicyNotFoundError';
    this.bucketName = bucketName;
  }
}

// The ETag the write carried no longer matches the stored policy, or the write
// asked to create a first policy where one exists. Nothing was written. Never
// retried here: the caller has to read the current document and decide again.
export class PolicyPreconditionFailedError extends Error {
  readonly bucketName: string;
  constructor(bucketName: string, options?: ErrorOptions) {
    super(`The policy of bucket "${bucketName}" changed since it was read`, options);
    this.name = 'PolicyPreconditionFailedError';
    this.bucketName = bucketName;
  }
}

// The storage system could not take its lock within its timeout because another
// change to the same principal or policy was in flight, or answered
// ServiceUnavailable. Nothing was written, and the same request may be retried.
export class PolicyConflictError extends Error {
  constructor(options?: ErrorOptions) {
    super('Another change to this policy was in flight', options);
    this.name = 'PolicyConflictError';
  }
}

// The storage system refused the document or the principal id. The message is
// the upstream one and is safe to show: it names the statement or field at
// fault and nothing about the tenant.
export class PolicyValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PolicyValidationError';
  }
}

// A policy write failed after the storage system had published revocations for
// it (see "revocation publish" in fil-one/RFC#30), so it committed nothing and
// the old policy stays in force. Retrying the same write is the documented
// recovery: each publish carries a fresh nonce.
export class PolicyPublishError extends Error {
  constructor(options?: ErrorOptions) {
    super('The storage system could not publish the policy change', options);
    this.name = 'PolicyPublishError';
  }
}

// A key or statement named a principal the tenant does not have: the member was
// never synced, or was removed.
export class PrincipalNotFoundError extends Error {
  readonly principalId: string;
  constructor(principalId: string, options?: ErrorOptions) {
    super(`Principal "${principalId}" does not exist at the storage system`, options);
    this.name = 'PrincipalNotFoundError';
    this.principalId = principalId;
  }
}

// A region serving the `iam` access model would not register or remove a
// member's principal. The membership write that needed it is refused and the
// error middleware answers with a 502 Bad Gateway; the user sends the same
// request again.
export class IamRegionRefusedError extends Error {
  readonly action: 'register' | 'remove';
  /** The regions that refused. */
  readonly regions: S3Region[];
  /** The regions that had already applied the change when the others refused. */
  readonly succeeded: S3Region[];
  constructor(
    action: 'register' | 'remove',
    regions: S3Region[],
    succeeded: S3Region[] = [],
    options?: ErrorOptions,
  ) {
    super(`${regions.join(', ')} refused to ${action} the member's principal`, options);
    this.name = 'IamRegionRefusedError';
    this.action = action;
    this.regions = regions;
    this.succeeded = succeeded;
  }
}
