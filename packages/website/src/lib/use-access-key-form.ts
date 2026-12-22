import { useEffect, useRef, useState } from 'react';

import type {
  AccessKey,
  AccessKeyBucketScope,
  AccessKeyPermission,
  CreateAccessKeyRequest,
  CreateAccessKeyResponse,
  CreatePrincipalAccessKeyRequest,
  GranularPermission,
  S3Region,
} from '@filone/shared';
import {
  CreateAccessKeySchema,
  CreatePrincipalAccessKeySchema,
  GRANULAR_PERMISSION_MAP,
  isBucketConfigPermission,
  isBucketPermission,
  isObjectPermission,
  supportsBucketManagement,
} from '@filone/shared';
import { supportsIamMethods } from './access-model.js';
import { createAccessKey } from './api.js';
import { expiresAtFromForm } from './time.js';
import type { ExpirationOption } from '../components/AccessKeyExpirationFields.js';
import { useToast } from '../components/Toast/index.js';
import { useMutation } from '@tanstack/react-query';
import { queryClient, queryKeys } from './query-client.js';

export type UseAccessKeyFormOptions = {
  defaultBucket?: string;
  defaultPermissions?: AccessKeyPermission[];
  region: S3Region;
  onSuccess: (response: CreateAccessKeyResponse) => void;
};

const FALLBACK_PERMISSIONS: AccessKeyPermission[] = [
  'read',
  'write',
  'list',
  'GetBucketVersioning',
  'GetBucketObjectLockConfiguration',
];

export function useAccessKeyForm({
  defaultBucket,
  defaultPermissions,
  region,
  onSuccess,
}: UseAccessKeyFormOptions) {
  const { toast } = useToast();

  const initialPermissions = defaultPermissions ?? FALLBACK_PERMISSIONS;

  const [keyName, setKeyName] = useState('');
  const [permissions, setPermissions] = useState<AccessKeyPermission[]>(initialPermissions);
  const [granularPermissions, setGranularPermissions] = useState<GranularPermission[]>([]);
  const [bucketScope, setBucketScope] = useState<AccessKeyBucketScope>(
    defaultBucket ? 'specific' : 'all',
  );
  const [selectedBuckets, setSelectedBuckets] = useState<string[]>(
    defaultBucket ? [defaultBucket] : [],
  );
  const [expiration, setExpiration] = useState<ExpirationOption>('never');
  const [customDate, setCustomDate] = useState<string | null>(null);
  const [chosenKeyType, setKeyType] = useState<AccessKey['type']>('principal');
  const [creating, setCreating] = useState(false);
  // Errors for a missing answer wait for the first submit, so an empty form does not open in red
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const prevRegionRef = useRef(region);
  useEffect(() => {
    if (prevRegionRef.current === region) return;
    prevRegionRef.current = region;
    setSelectedBuckets([]);
    // Drop bucket-management permissions when the new region can't support
    // them, and the bucket-configuration writes when it is not a Forge
    // region. A permission left behind would keep the form unsubmittable
    // with nothing visible to clear, since its checkbox is disabled.
    if (!supportsBucketManagement(region)) {
      setPermissions((prev) => prev.filter((p) => !isBucketPermission(p)));
    }
    if (!supportsIamMethods(region)) {
      setPermissions((prev) => prev.filter((p) => !isBucketConfigPermission(p)));
    }
  }, [region]);

  // On an `iam` region a key is personal unless the caller chooses a service
  // key. Every other region takes only service keys.
  const isOnIamRegion = supportsIamMethods(region);
  const keyType = isOnIamRegion ? chosenKeyType : 'service';
  const expiresAt = expiresAtFromForm(expiration, customDate);
  const request = buildCreateKeyRequest(keyType, {
    keyName,
    permissions,
    granularPermissions,
    bucketScope,
    selectedBuckets,
    region,
    expiresAt,
  });
  const schema = keyType === 'principal' ? CreatePrincipalAccessKeySchema : CreateAccessKeySchema;
  // Custom expiry with no date would otherwise pass as `null`, which means never expires
  const missingCustomDate = expiration === 'custom' && !customDate;
  const isValid = schema.safeParse(request).success && !missingCustomDate;
  const canSubmit = !creating && isValid;
  const missingFieldErrors = getMissingFieldMessages({
    keyName,
    missingBuckets:
      keyType === 'service' && bucketScope === 'specific' && selectedBuckets.length === 0,
    missingCustomDate,
  });
  const fieldErrors: MissingFieldMessages = submitAttempted ? missingFieldErrors : {};
  const refusedFields: Record<AccessKeyFormField, boolean> = {
    // Asked of the name alone, since the whole schema stops at a bad name and hides the rest
    keyName: !schema.shape.keyName.safeParse(keyName).success,
    permissions: keyType === 'service' && permissions.length === 0,
    buckets: !!missingFieldErrors.buckets,
    customDate: missingCustomDate,
  };

  function handlePermissionsChange(newPermissions: AccessKeyPermission[]) {
    setPermissions(newPermissions);
    // Remove granulars that no longer belong to any selected object permission.
    const validGranular = new Set(
      newPermissions.filter(isObjectPermission).flatMap((p) => GRANULAR_PERMISSION_MAP[p]),
    );
    setGranularPermissions((prev) => prev.filter((g) => validGranular.has(g)));
  }

  function reset() {
    setKeyName('');
    setPermissions(initialPermissions);
    setGranularPermissions([]);
    setBucketScope(defaultBucket ? 'specific' : 'all');
    setSelectedBuckets(defaultBucket ? [defaultBucket] : []);
    setExpiration('never');
    setCustomDate(null);
    setKeyType('principal');
    setCreating(false);
    setSubmitAttempted(false);
  }

  const createKeyMutation = useMutation({
    mutationFn: (body: CreateAccessKeyRequest | CreatePrincipalAccessKeyRequest) => {
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new Error(parsed.error.issues[0].message);
      }
      setCreating(true);
      return createAccessKey(body);
    },
    onSuccess: (response) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.accessKeys });
      void queryClient.invalidateQueries({ queryKey: queryKeys.usage });
      setCreating(false);
      onSuccess(response);
    },
    onError: (err) => {
      setCreating(false);
      console.error('Failed to create access key:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to create access key');
    },
  });

  function handleSubmit(e?: { preventDefault(): void }) {
    e?.preventDefault();
    if (creating) return;
    setSubmitAttempted(true);
    if (!isValid) {
      // Each refused field says why underneath; focus goes to the first, as on Create bucket
      const firstRefused = FIELD_ORDER.find((field) => refusedFields[field]);
      if (firstRefused) {
        document.getElementById(FIELD_IDS[firstRefused])?.focus();
        return;
      }
      // Anything else the schema refuses has no field to say it under, so a toast does
      const issue = schema.safeParse(request).error?.issues[0];
      if (issue) toast.error(issue.message);
      return;
    }
    createKeyMutation.mutate(request);
  }

  return {
    keyName,
    setKeyName,
    permissions,
    setPermissions: handlePermissionsChange,
    granularPermissions,
    setGranularPermissions,
    bucketScope,
    setBucketScope,
    selectedBuckets,
    setSelectedBuckets,
    expiration,
    setExpiration,
    customDate,
    setCustomDate,
    expiresAt,
    isOnIamRegion,
    /** Always `'service'` outside an `iam` region. */
    keyType,
    setKeyType,
    /** The request as it would be sent, for a caller that submits it alongside another write. */
    request,
    /** The schema that validates `request`. */
    schema,
    creating,
    canSubmit,
    /** What is missing, said under each field once a submit has been tried. */
    fieldErrors,
    handleSubmit,
    reset,
  };
}

/** A field left empty that the form needs, and what to say under it. */
export interface MissingFieldMessages {
  keyName?: string;
  buckets?: string;
  customDate?: string;
}

/** A field a submit can be refused over. */
type AccessKeyFormField = 'keyName' | 'permissions' | 'buckets' | 'customDate';

/** The element each refused field sends focus to. */
export const FIELD_IDS: Record<AccessKeyFormField, string> = {
  keyName: 'key-name',
  permissions: 'key-permissions',
  buckets: 'key-buckets',
  customDate: 'key-expiry-date',
};

/** Top to bottom, as the form shows them, so focus goes to the first one a reader meets. */
const FIELD_ORDER: AccessKeyFormField[] = ['keyName', 'permissions', 'buckets', 'customDate'];

function getMissingFieldMessages(fields: {
  keyName: string;
  missingBuckets: boolean;
  missingCustomDate: boolean;
}): MissingFieldMessages {
  return {
    keyName: fields.keyName.trim() ? undefined : 'Enter a key name.',
    buckets: fields.missingBuckets ? 'Select at least one bucket.' : undefined,
    customDate: fields.missingCustomDate ? 'Pick an expiry date.' : undefined,
  };
}

function buildCreateKeyRequest(
  keyType: AccessKey['type'],
  fields: {
    keyName: string;
    permissions: AccessKeyPermission[];
    granularPermissions: GranularPermission[];
    bucketScope: AccessKeyBucketScope;
    selectedBuckets: string[];
    region: S3Region;
    expiresAt: string | null;
  },
): CreateAccessKeyRequest | CreatePrincipalAccessKeyRequest {
  const keyName = fields.keyName.trim();
  const { region, expiresAt } = fields;
  if (keyType === 'principal') return { keyName, region, expiresAt };
  return {
    keyName,
    permissions: fields.permissions,
    granularPermissions:
      fields.granularPermissions.length > 0 ? fields.granularPermissions : undefined,
    bucketScope: fields.bucketScope,
    buckets: fields.bucketScope === 'specific' ? fields.selectedBuckets : undefined,
    region,
    expiresAt,
  };
}
