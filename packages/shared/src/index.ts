export { buildAuth0AuthorizeUrl } from './auth.ts';
export type { Auth0LoginUrlOptions } from './auth.ts';

export {
  Stage,
  DOCS_URL,
  S3_REGION,
  S3Region,
  REGION_LABELS,
  FOUNDATION_EMAIL_DOMAIN,
  isFoundationEmail,
  formatRegion,
  getRegionLabel,
  getAvailableRegions,
  getAvailableNetworks,
  NETWORK_ID_BY_REGION,
  getNetworkIdForRegion,
  getRegionsForNetwork,
  isSupportedRegion,
  supportsBucketManagement,
  getRegionAccessModel,
  supportsIamMethods,
  getS3Endpoint,
  getAuth0Domain,
  getStageFromHostname,
  PROD_CONSOLE_HOST,
  PROD_CONSOLE_ALIAS_HOSTS,
  MARKETING_URL_BY_CONSOLE_ORIGIN,
  logoutReturnTo,
  AUTH0_DOMAIN_BY_CONSOLE_ORIGIN,
  OAUTH_STATE_COOKIE,
  CSRF_COOKIE_NAME,
  ORG_ID_HEADER,
  GB_BYTES,
  TB_BYTES,
  TRIAL_STORAGE_LIMIT,
  TRIAL_EGRESS_LIMIT,
  TRIAL_DURATION_DAYS,
  TRIAL_GRACE_DAYS,
  PAID_GRACE_DAYS,
  UNLIMITED,
  getTrialCapLimits,
  getUsageLimits,
  senderAddress,
} from './constants.ts';
export type { StorageNetwork } from './constants.ts';
export type {
  AccessModel,
  TrialCapOverrides,
  UsageLimits,
  StageLike,
  S3RegionLike,
  NonEmptyArray,
} from './constants.ts';
export { formatBytes, formatBytesShort, bytesAxisFormatter } from './formatBytes.ts';
export { UUID_PATTERN, isUuid } from './uuid.ts';
export type {
  MeResponse,
  OrgMembershipSummary,
  MfaEnrollment,
  PasskeyEnrollment,
  UpdateProfileRequest,
  UpdateProfileResponse,
  PresignAvatarRequest,
  PresignAvatarResponse,
  RegenerateRecoveryCodeResponse,
  StepUpRequiredResponse,
} from './api/me.ts';
export {
  PASSKEY_PER_USER_LIMIT,
  UpdateProfileSchema,
  AVATAR_CONTENT_TYPES,
  AVATAR_MAX_BYTES,
  PresignAvatarSchema,
} from './api/me.ts';

export type { PreferencesResponse, UpdatePreferencesRequest } from './api/preferences.ts';
export { UpdatePreferencesSchema } from './api/preferences.ts';
export type {
  ConsoleContactSalesRequest,
  ConsoleFormName,
  ConsoleSupportRequest,
  FormSubmittedResponse,
  SupportCategory,
} from './api/forms.ts';
export {
  CONSOLE_FORM_NAMES,
  CONTACT_FIELD_MAX_LENGTH,
  ConsoleContactSalesRequestSchema,
  ConsoleSupportRequestSchema,
  SUPPORT_CATEGORIES,
} from './api/forms.ts';

export { getProvider, isSocialConnection } from './connection-providers.ts';
export type { ConnectionProvider } from './connection-providers.ts';
export {
  OrgRole,
  isOrgRole,
  OrgNameSchema,
  UpdateOrgSchema,
  CreateOrgSchema,
  PresignOrgLogoSchema,
  ORG_NAME_MIN_LENGTH,
  ORG_NAME_MAX_LENGTH,
  ORG_NAME_PATTERN,
  ORG_NAME_DISALLOWED_CHARS,
  ORG_LOGO_CONTENT_TYPES,
  ORG_LOGO_MAX_BYTES,
  MAX_OWNED_ORGS,
} from './api/org.ts';
export type {
  OrgMembershipSource,
  UpdateOrgRequest,
  UpdateOrgResponse,
  CreateOrgRequest,
  CreateOrgResponse,
  PresignOrgLogoRequest,
  PresignOrgLogoResponse,
} from './api/org.ts';

export {
  INVITATION_STATUSES,
  INVITE_EXPIRY_DAYS,
  INVITE_TOKEN_MAX_LENGTH,
  INVITE_TOKEN_MIN_LENGTH,
  MAX_PENDING_INVITATIONS_PER_ORG,
  AcceptInvitationSchema,
  CreateInvitationSchema,
  InvitedRoleSchema,
} from './api/invitations.ts';
export type {
  AcceptInvitationRequest,
  AcceptInvitationResponse,
  CreateInvitationRequest,
  CreateInvitationResponse,
  InvitationStatus,
  InvitationSummary,
  InviteEmailMismatchResponse,
  ListInvitationsResponse,
} from './api/invitations.ts';

export { TransferOwnershipSchema, UpdateMemberRoleSchema } from './api/members.ts';
export type {
  ListMembersResponse,
  MemberSummary,
  AccessKeySummary,
  RemoveMemberResponse,
  RoleChangePreviewResponse,
  UpdateMemberRoleFailure,
  TransferOwnershipRequest,
  TransferOwnershipResponse,
  UpdateMemberRoleRequest,
  UpdateMemberRoleResponse,
} from './api/members.ts';

export type {
  AuditQueryFilters,
  AuditQueryRequest,
  AuditWindow,
  ListAuditEventsResponse,
} from './api/audit.ts';
export {
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_MAX_ROWS,
  AUDIT_PAGE_SIZE,
  AuditQuerySchema,
  MALFORMED_CURSOR,
} from './api/audit.ts';

export {
  AUDIT_EVENT_TYPES,
  AUDIT_EVENT_TYPE_LABELS,
  AUDIT_ACTOR_KINDS,
  AUDIT_EVENT_PHASES,
  AUDIT_OUTCOMES,
  AUDIT_REDACTED,
  AUDIT_RETENTION_DAYS,
  AUDIT_KEY_ID_SUFFIX_LENGTH,
  AUDIT_SECRET_BLOB_MIN_LENGTH,
  CREDENTIAL_VALUE_PATTERNS,
  PROHIBITED_AUDIT_CONTENT,
  PROHIBITED_AUDIT_FIELD_PATTERNS,
  TWO_PHASE_AUDIT_EVENT_TYPES,
  auditKeyIdSuffix,
  getAuditEventTypeLabel,
  isAuditEventType,
  looksLikeCredential,
} from './audit.ts';
export type {
  AuditActor,
  AuditActorKind,
  AuditCompletionPhase,
  AuditDetailRecord,
  AuditDetailValue,
  AuditEvent,
  AuditEventDetails,
  AuditEventPhase,
  AuditEventRecord,
  AuditEventType,
  AuditIntentPhase,
  AuditKeyKind,
  AuditOutcome,
  RevocationTrigger,
  AuditPhaseFields,
  AuditSinglePhase,
  AuditSubject,
  BucketPolicyChangeTrigger,
  BucketPolicyEventDetails,
  CommittableAuditEvent,
  StandaloneAuditEvent,
  TwoPhaseAuditEvent,
  TwoPhaseAuditEventType,
  VendorBackedKeyEvent,
} from './audit.ts';

export {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLE_RANK,
  permissionsForRole,
  roleHasPermission,
  canManageTargetRole,
  canChangeRole,
  roleNarrows,
  NO_ROLE,
} from './permissions.ts';
export type { Permission } from './permissions.ts';

export {
  ACCESS_KEY_PERMISSION_REQUIREMENT,
  GRANULAR_PERMISSION_REQUIREMENT,
  excessKeyPermissions,
  canRetainAccessKey,
} from './access-key-permissions.ts';
export type {
  ExcessKeyPermission,
  AccessKeyRevocationReason,
  KeyRetentionResult,
  ServiceKeyGrant,
} from './access-key-permissions.ts';

export { ROUTE_MANIFEST } from './route-manifest.ts';
export type {
  RouteCategory,
  RouteHandler,
  RouteManifestEntry,
  RouteRequirement,
} from './route-manifest.ts';
export { ApiErrorCode } from './api/coreInterfaces.ts';
export type { ErrorResponse } from './api/coreInterfaces.ts';

export {
  POLICY_ACTIONS,
  POLICY_ACTION_WILDCARD,
  POLICY_ACTION_GROUPS,
  POLICY_ACTION_GROUP_LABELS,
  POLICY_ACTION_LABELS,
  POLICY_EFFECTS,
  POLICY_SID_MAX_LENGTH,
  POLICY_WILDCARD_PRINCIPAL,
  RETENTION_WRITE_ACTIONS,
  CREATOR_ACTIONS,
  BucketPolicySchema,
  PolicyStatementSchema,
  PutBucketPolicyRequestSchema,
  POLICY_VERSION,
  buildStatement,
  fromPrincipalArn,
  getCreatorBucketPolicy,
  getEffectiveActions,
  getNamedPrincipals,
  getPolicyActionsInGroup,
  getPrincipalIds,
  getStatementResources,
  hasNewRetentionGrants,
  toPolicyPrincipal,
  toPrincipalArn,
} from './api/bucket-policies.ts';
export type {
  BucketPolicy,
  GetBucketPolicyResponse,
  MemberBucketAccess,
  PolicyAction,
  PolicyActionGroup,
  PolicyActionOrWildcard,
  PolicyEffect,
  PolicyPrincipal,
  PolicyStatement,
  PutBucketPolicyRequest,
} from './api/bucket-policies.ts';
export {
  DELETION_CODE_LENGTH,
  DELETION_CODE_TTL_MINUTES,
  DeletionCodeSchema,
  DeleteAccountSchema,
} from './api/account-deletion.ts';
export type {
  DeleteAccountRequest,
  RequestAccountDeletionResponse,
  ConfirmAccountDeletionResponse,
} from './api/account-deletion.ts';

export type {
  Bucket,
  BucketDetails,
  ListBucketsResponse,
  ListBucketsQuery,
  BucketSortKey,
  SortDirection,
  CreateBucketRequest,
  CreateBucketResponse,
  GetBucketResponse,
  DeleteBucketRequest,
  BucketAnalyticsResponse,
} from './api/buckets.ts';

export {
  BUCKET_NAME_MIN_LENGTH,
  BUCKET_NAME_MAX_LENGTH,
  BUCKET_NAME_PATTERN,
  BUCKET_SORT_KEYS,
  SORT_DIRECTIONS,
  RETENTION_MODES,
  RETENTION_DURATION_TYPES,
  RETENTION_MAX_DAYS,
  RETENTION_MAX_YEARS,
  CreateBucketSchema,
  listBucketsUnavailableMessage,
  isRagCompanionBucket,
} from './api/buckets.ts';

export type { RetentionMode, RetentionDurationType } from './api/buckets.ts';

export type {
  S3Object,
  S3ObjectVersion,
  ListObjectsRequest,
  ListObjectsResponse,
  ListObjectVersionsResponse,
  DeleteObjectRequest,
  ObjectMetadataResponse,
  ObjectRetentionInfo,
} from './api/objects.ts';

export type {
  PresignOp,
  PresignRequest,
  PresignHttpMethod,
  PresignResponseItem,
  PresignResponse,
} from './api/presign.ts';

export { PresignOpSchema, PresignRequestSchema } from './api/presign.ts';

export type {
  BulkDeleteFailure,
  BulkDeleteJob,
  CreateBulkDeleteJobRequest,
  CreateBulkDeleteJobResponse,
  GetBulkDeleteJobResponse,
} from './api/bulk-delete.ts';

export {
  BulkDeleteJobStatus,
  BulkDeleteScope,
  CreateBulkDeleteJobSchema,
  MAX_REPORTED_BULK_DELETE_FAILURES,
  TERMINAL_BULK_DELETE_STATUSES,
  isTerminalBulkDeleteStatus,
} from './api/bulk-delete.ts';

export {
  QueryBucketSchema,
  QUERY_DEFAULT_TOP_K,
  QUERY_MAX_TOP_K,
  SUPPORTED_COMPLETION_MODELS,
  SUPPORTED_COMPLETION_MODEL_IDS,
  SetBucketRagEnabledSchema,
} from './api/rag.ts';

export type {
  QueryBucketRequest,
  QueryBucketResponse,
  CompletionModel,
  BucketRagStatus,
  BucketRagSyncState,
  SetBucketRagEnabledRequest,
  BucketRagEnablementResponse,
} from './api/rag.ts';

export {
  RAG_ENGINE_REGIONS,
  usesRagEngine,
  RAG_COMPANION_BUCKET_PREFIX,
  RAG_SEARCH_MODES,
  RAG_ENGINE_API_VERSION,
  RagEngineTargetSchema,
  RagEngineTargetRequestSchema,
  RagEngineQueryRequestSchema,
} from './api/rag-engine.ts';

export type {
  RagSearchMode,
  RagEngineTarget,
  RagEngineTargetRequest,
  RagEngineQueryRequest,
  RagEngineIndexInfo,
  RagEngineDatasetInfo,
  RagEngineSyncState,
  RagEngineStatus,
  RagEngineVersion,
  RagEngineVersionsResponse,
  RagCitation,
  RagQueryTrace,
  RagEngineQueryResponse,
  BucketRagEngineResponse,
} from './api/rag-engine.ts';

export {
  ACCESS_KEY_PERMISSIONS,
  ACCESS_KEY_BUCKET_SCOPES,
  OBJECT_PERMISSIONS,
  BUCKET_PERMISSIONS,
  BUCKET_INFO_PERMISSIONS,
  BUCKET_CONFIG_PERMISSIONS,
  isBucketPermission,
  isBucketInfoPermission,
  isBucketConfigPermission,
  isObjectPermission,
  GRANULAR_PERMISSIONS,
  GRANULAR_PERMISSION_MAP,
  GRANULAR_PERMISSION_LABELS,
  BUCKET_PERMISSION_LABELS,
  BUCKET_INFO_PERMISSION_LABELS,
  BUCKET_CONFIG_PERMISSION_LABELS,
  KEY_NAME_MAX_LENGTH,
  KEY_NAME_PATTERN,
  RESERVED_KEY_NAME_PREFIX,
  isReservedKeyName,
  CreateAccessKeySchema,
  CreatePrincipalAccessKeySchema,
} from './api/access-keys.ts';
export type {
  AccessKeyStatus,
  AccessKeyPermission,
  AccessKeyBucketScope,
  ObjectPermission,
  BucketPermission,
  BucketInfoPermission,
  BucketConfigPermission,
  GranularPermission,
  AccessKey,
  ServiceAccessKey,
  PrincipalAccessKey,
  ListAccessKeysResponse,
  CreateAccessKeyRequest,
  CreateAccessKeyResponse,
  RotateAccessKeyResponse,
  DeleteAccessKeyRequest,
  CreatePrincipalAccessKeyRequest,
} from './api/access-keys.ts';

export {
  RAG_KEY_TOKEN_PREFIX,
  RAG_KEY_DISPLAY_PREFIX_LENGTH,
  RAG_KEY_MAX_BUCKETS,
  RAG_KEY_BUCKET_SCOPES,
  RagKeyBucketRefSchema,
  CreateRagApiKeySchema,
} from './api/rag-api-keys.ts';
export type {
  RagKeyBucketScope,
  RagKeyBucketRef,
  RagApiKey,
  ListRagApiKeysResponse,
  CreateRagApiKeyRequest,
  CreateRagApiKeyResponse,
} from './api/rag-api-keys.ts';

export { ACTIVITY_ACTION_LABELS, getActivityActionLabel } from './api/dashboard.ts';

export type {
  UsageDataPoint,
  UsageTrendsPeriod,
  UsageTrendsRequest,
  UsageTrendsResponse,
  BucketActivity,
  ObjectActivity,
  KeyActivity,
  RecentActivity,
  RecentActivityResponse,
} from './api/dashboard.ts';

export type { UsageResponse } from './api/usage.ts';

export {
  PlanId,
  BillingMode,
  SubscriptionStatus,
  mapStripeStatus,
  ActivateSubscriptionRequestSchema,
  CheckPromotionCodeRequestSchema,
} from './api/billing.ts';
export type {
  Plan,
  Subscription,
  SubscriptionDiscount,
  PercentOffDiscount,
  AmountOffDiscount,
  PaymentMethod,
  BillingInfo,
  CreateSetupIntentResponse,
  ActivateSubscriptionRequest,
  ActivateSubscriptionResponse,
  CheckPromotionCodeRequest,
  CheckPromotionCodeResponse,
  CreatePortalSessionResponse,
  Invoice,
  ListInvoicesResponse,
} from './api/billing.ts';
export type { TenantStatus } from './api/tenants.ts';
