import type { S3Region } from '@filone/shared';
import { KEY_NAME_MAX_LENGTH, RESERVED_KEY_NAME_PREFIX, isReservedKeyName } from '@filone/shared';
import { FIELD_IDS, useAccessKeyForm } from '../lib/use-access-key-form.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { AccessKeyBucketScopeFields } from './AccessKeyBucketScopeFields.js';
import { AccessKeyExpirationFields } from './AccessKeyExpirationFields.js';
import { AccessKeyPermissionsFields } from './AccessKeyPermissionsFields.js';
import { Alert } from './Alert.js';
import { FormField } from './FormField.js';
import { Input, type InputSize } from './Input.js';
import { RadioOption } from './RadioOption.js';
import { NetworkRegionSelect } from './NetworkRegionSelect.js';

// Inverse of KEY_NAME_PATTERN's character class — finds disallowed chars
const INVALID_KEY_CHAR = /[^a-zA-Z0-9 _\-.]/g;

type AccessKeyFormFieldsProps = {
  form: ReturnType<typeof useAccessKeyForm>;
  pinnedBucket?: string;
  region: S3Region;
  /** When provided, renders the region selector. Omit to hide it (caller owns the region). */
  onRegionChange?: (region: S3Region) => void;
  /** Height of the key name, region and custom date controls. A full page uses `lg`, as Create bucket does. */
  fieldSize?: InputSize;
};

export function AccessKeyFormFields({
  form,
  pinnedBucket,
  region,
  onRegionChange,
  fieldSize = 'md',
}: AccessKeyFormFieldsProps) {
  const {
    keyName,
    setKeyName,
    permissions,
    setPermissions,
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
    fieldErrors,
  } = form;

  // Bucket policies do not apply to a service key, so on an iam region only
  // roles with `keys.create_service` may mint one.
  const canMintServiceKey = useHasPermission('keys.create_service');
  const invalidChars = [...new Set(keyName.match(INVALID_KEY_CHAR) ?? [])];
  const overLimit = keyName.length > KEY_NAME_MAX_LENGTH;
  const reservedName = isReservedKeyName(keyName);
  const keyNameError =
    invalidChars.length > 0
      ? `Not allowed: ${invalidChars.map((c) => `"${c}"`).join(', ')}`
      : overLimit
        ? `${keyName.length}/${KEY_NAME_MAX_LENGTH} characters, too long`
        : reservedName
          ? `Names starting with "${RESERVED_KEY_NAME_PREFIX}" are reserved for Fil One.`
          : fieldErrors.keyName;

  return (
    <div className="flex flex-col gap-6">
      {/* Key name */}
      <FormField
        htmlFor="key-name"
        label="Key name"
        description="A descriptive name helps identify this key in your list."
        error={keyNameError}
      >
        <Input
          id={FIELD_IDS.keyName}
          value={keyName}
          invalid={!!keyNameError}
          onChange={setKeyName}
          placeholder="e.g., Production API Key"
          inputSize={fieldSize}
        />
      </FormField>

      {/* Regions — only rendered when the caller supplies an onRegionChange handler.
          A key belongs to a storage network, so the choice is one network at a
          time and the key works at every region that network serves. */}
      {onRegionChange && (
        <FormField
          htmlFor="key-region"
          label="Region(s)"
          description="This key works with buckets in these regions."
        >
          <NetworkRegionSelect
            id="key-region"
            value={region}
            onChange={onRegionChange}
            size={fieldSize}
          />
        </FormField>
      )}

      {/* On an `iam` region the key belongs to the caller by default and
          carries nothing of its own. A caller with `keys.create_service` may
          instead mint a service key, which carries its own permissions and
          bucket list. */}
      {form.isOnIamRegion && canMintServiceKey && (
        <FormField label="What kind of key?">
          <div className="flex flex-col gap-2 sm:flex-row">
            <RadioOption
              name="key-kind"
              value="principal"
              testId="access-key-type-principal"
              checked={form.keyType === 'principal'}
              onChange={() => form.setKeyType('principal')}
              description="Acts as you. Each bucket's policy decides what it can reach."
            >
              Personal key
            </RadioOption>
            <RadioOption
              name="key-kind"
              value="service"
              testId="access-key-type-service"
              checked={form.keyType === 'service'}
              onChange={() => form.setKeyType('service')}
              description="Has its own permissions. Ignores bucket policies."
            >
              Service key
            </RadioOption>
          </div>
        </FormField>
      )}

      {form.keyType === 'principal' ? (
        // The Personal key option already says this when the choice is shown.
        !canMintServiceKey && (
          <div data-testid="access-key-follows-bucket-policy">
            <Alert
              variant="blue"
              assertive={false}
              description="This key acts as you. What it can reach is decided by each bucket's policy."
            />
          </div>
        )
      ) : (
        <>
          {/* Permissions */}
          <FormField
            label="What can this key do?"
            error={permissions.length === 0 ? 'Select at least one permission.' : undefined}
          >
            <AccessKeyPermissionsFields
              id={FIELD_IDS.permissions}
              value={permissions}
              onChange={setPermissions}
              granularPermissions={granularPermissions}
              onGranularPermissionsChange={setGranularPermissions}
              region={region}
            />
          </FormField>

          {/* Bucket scope */}
          <FormField
            label="Which buckets can this key access?"
            description="Restrict access to specific buckets or allow all buckets in this region"
            error={fieldErrors.buckets}
          >
            {/* Takes focus after a submit that left no bucket picked, so the reader lands here */}
            <div
              id={FIELD_IDS.buckets}
              role="group"
              aria-label="Which buckets can this key access?"
              tabIndex={-1}
              className="rounded-lg focus-visible:brand-outline"
            >
              <AccessKeyBucketScopeFields
                bucketScope={bucketScope}
                onBucketScopeChange={setBucketScope}
                selectedBuckets={selectedBuckets}
                onSelectedBucketsChange={setSelectedBuckets}
                pinnedBucket={pinnedBucket}
                region={region}
              />
            </div>
          </FormField>
        </>
      )}

      {/* Expiration */}
      <FormField
        label="When should it expire?"
        description="Set an expiration date for added security."
        error={fieldErrors.customDate}
      >
        <AccessKeyExpirationFields
          value={expiration}
          customDate={customDate}
          onChange={setExpiration}
          onDateChange={setCustomDate}
          size={fieldSize}
          dateId={FIELD_IDS.customDate}
          dateInvalid={!!fieldErrors.customDate}
        />
      </FormField>
    </div>
  );
}
