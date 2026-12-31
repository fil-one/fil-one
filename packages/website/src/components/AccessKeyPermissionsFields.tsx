import { useEffect, useState } from 'react';
import { CaretRightIcon } from '@phosphor-icons/react/dist/ssr';
import type {
  AccessKeyPermission,
  BucketInfoPermission,
  BucketConfigPermission,
  BucketPermission,
  GranularPermission,
  ObjectPermission,
  S3Region,
} from '@filone/shared';
import {
  ACCESS_KEY_PERMISSION_REQUIREMENT,
  BUCKET_INFO_PERMISSIONS,
  BUCKET_INFO_PERMISSION_LABELS,
  BUCKET_CONFIG_PERMISSIONS,
  BUCKET_CONFIG_PERMISSION_LABELS,
  BUCKET_PERMISSIONS,
  BUCKET_PERMISSION_LABELS,
  GRANULAR_PERMISSION_MAP,
  GRANULAR_PERMISSION_LABELS,
  GRANULAR_PERMISSION_REQUIREMENT,
  supportsBucketManagement,
  supportsIamMethods,
} from '@filone/shared';

import { usePermissions } from '../lib/use-permissions.js';
import { PERMISSION_OPTIONS } from '../lib/access-key-permission-options.js';
import { Checkbox } from './Checkbox';
import { CheckboxRow } from './CheckboxRow.js';

type AccessKeyPermissionsFieldsProps = {
  /** Lets the form send focus to the list when no permission was picked. */
  id?: string;
  value: AccessKeyPermission[];
  onChange: (value: AccessKeyPermission[]) => void;
  granularPermissions: GranularPermission[];
  onGranularPermissionsChange: (value: GranularPermission[]) => void;
  region: S3Region;
};

export function AccessKeyPermissionsFields({
  id,
  value,
  onChange,
  granularPermissions,
  onGranularPermissionsChange,
  region,
}: AccessKeyPermissionsFieldsProps) {
  // A key carries authority out of the console, so the create handler caps what
  // it may carry at what the creator holds. Offering a checkbox above that cap
  // builds a form whose only outcome is a 403 naming a permission the caller
  // cannot see — so the same two tables the server reads decide what is offered
  // here. `PutObjectRetention` and `PutObjectLegalHold` are the sharp end:
  // `privileged.grant` is an Owner's, and the rows simply are not there for
  // anyone else.
  const { has, isPending, isError } = usePermissions();
  // Which object permissions show their finer options. Closed to start: most keys never need
  // them, and the list stays short until someone asks.
  const [expanded, setExpanded] = useState<ObjectPermission[]>([]);
  const mayGrant = (keyPermission: AccessKeyPermission) =>
    has(ACCESS_KEY_PERMISSION_REQUIREMENT[keyPermission]);
  const mayGrantGranular = (granular: GranularPermission) =>
    has(GRANULAR_PERMISSION_REQUIREMENT[granular]);

  // Hiding a row decides only what can be added. A box checked before a
  // demotion is still in the form's state, and submitting it earns the 403 the
  // rows above are here to avoid, so the selection is pruned to the same
  // ceiling from the same two tables. Only once `/me` has answered: `has`
  // grants nothing while the query is pending or failed, and pruning on that
  // would clear the form's default selection with nothing to put it back.
  const ceilingKnown = !isPending && !isError;
  const allowed = value.filter(mayGrant);
  const allowedGranular = granularPermissions.filter(mayGrantGranular);
  useEffect(() => {
    if (!ceilingKnown) return;
    if (allowed.length !== value.length) onChange(allowed);
    if (allowedGranular.length !== granularPermissions.length) {
      onGranularPermissionsChange(allowedGranular);
    }
  });

  function toggleBasic(permission: ObjectPermission) {
    if (value.includes(permission)) {
      onChange(value.filter((p) => p !== permission));
      const toRemove = new Set(GRANULAR_PERMISSION_MAP[permission]);
      onGranularPermissionsChange(granularPermissions.filter((g) => !toRemove.has(g)));
    } else {
      onChange([...value, permission]);
    }
  }

  function toggleExpanded(permission: ObjectPermission) {
    setExpanded((open) =>
      open.includes(permission) ? open.filter((p) => p !== permission) : [...open, permission],
    );
  }

  function toggleGranular(granular: GranularPermission) {
    if (granularPermissions.includes(granular)) {
      onGranularPermissionsChange(granularPermissions.filter((g) => g !== granular));
    } else {
      onGranularPermissionsChange([...granularPermissions, granular]);
    }
  }

  function toggleBucket(
    permission: BucketPermission | BucketInfoPermission | BucketConfigPermission,
  ) {
    if (value.includes(permission)) {
      onChange(value.filter((p) => p !== permission));
    } else {
      onChange([...value, permission]);
    }
  }

  return (
    // Pulled out by the rows' own padding, so the headings and checkboxes line up with the field's
    // label while each row's hover background still has room around its content. The top padding keeps
    // the focus outline clear of the first heading, and the margin cancels it
    <div
      id={id}
      role="group"
      aria-label="What can this key do?"
      tabIndex={-1}
      className="-mx-3 -mt-1 flex flex-col gap-4 rounded-lg pt-1 focus-visible:brand-outline"
      data-testid="access-key-permissions"
    >
      <Section title="Object permissions" testId="permissions-section-object">
        {PERMISSION_OPTIONS.filter((option) => mayGrant(option.value)).map((option) => {
          const isChecked = value.includes(option.value);
          const granularOptions = GRANULAR_PERMISSION_MAP[option.value].filter(mayGrantGranular);
          const isExpanded = expanded.includes(option.value);
          const selectedCount = granularOptions.filter((g) =>
            granularPermissions.includes(g),
          ).length;
          const granularListId = `granular-permissions-${option.value}`;

          return (
            <div key={option.value}>
              <label
                data-testid={`permission-${option.value}`}
                className="flex cursor-pointer items-start gap-3 rounded-lg px-3 py-2 transition-colors hover:bg-surface-hover"
              >
                <Checkbox
                  aria-label={option.label}
                  checked={isChecked}
                  onChange={() => toggleBasic(option.value)}
                />
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium text-zinc-900">{option.label}</span>
                  <span className="text-meta text-zinc-500">{option.description}</span>
                </div>
              </label>

              {isChecked && granularOptions.length > 0 && (
                // Starts under the label, past the checkbox and its gap
                <button
                  type="button"
                  data-testid={`granular-toggle-${option.value}`}
                  aria-expanded={isExpanded}
                  aria-controls={granularListId}
                  onClick={() => toggleExpanded(option.value)}
                  className="group mb-1 ml-10 flex items-center gap-1 rounded-md text-meta text-zinc-500 transition-colors duration-150 hover:text-zinc-900 focus-visible:brand-outline"
                >
                  <CaretRightIcon
                    size={10}
                    aria-hidden="true"
                    className="shrink-0 transition-transform duration-150 group-aria-expanded:rotate-90 motion-reduce:transition-none"
                  />
                  {/* Each checked permission has this button, so its name says which one it opens */}
                  More options <span className="sr-only">for {option.label}</span>
                  {selectedCount > 0 && (
                    <span className="text-zinc-900">· {selectedCount} selected</span>
                  )}
                </button>
              )}

              {isChecked && isExpanded && granularOptions.length > 0 && (
                <div
                  id={granularListId}
                  className="ml-9 mb-1 flex flex-col border-l-2 border-line-subtle pl-2"
                >
                  {granularOptions.map((granular) => {
                    const meta = GRANULAR_PERMISSION_LABELS[granular];
                    return (
                      <label
                        key={granular}
                        data-testid={`granular-permission-${granular}`}
                        className="flex cursor-pointer items-start gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-hover"
                      >
                        <Checkbox
                          aria-label={meta.label}
                          checked={granularPermissions.includes(granular)}
                          onChange={() => toggleGranular(granular)}
                        />
                        <div className="flex flex-col gap-0.5">
                          <span className="text-xs font-medium text-zinc-800">{meta.label}</span>
                          {meta.description && (
                            <span className="text-meta text-zinc-500">{meta.description}</span>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </Section>

      <Section title="Bucket management" testId="permissions-section-bucket">
        <BucketManagementFields
          permissions={value}
          onToggle={toggleBucket}
          region={region}
          mayGrant={mayGrant}
        />
      </Section>
    </div>
  );
}

function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col" data-testid={testId}>
      <p className="mb-1 px-3 text-meta font-medium uppercase tracking-wider text-zinc-500">
        {title}
      </p>
      {children}
    </div>
  );
}

type BucketManagementFieldsProps = {
  permissions: AccessKeyPermission[];
  onToggle: (permission: BucketPermission | BucketInfoPermission | BucketConfigPermission) => void;
  region: S3Region;
  /** Whether the caller's role can put this permission on a key at all. */
  mayGrant: (permission: AccessKeyPermission) => boolean;
};

function BucketManagementFields({
  permissions,
  onToggle,
  region,
  mayGrant,
}: BucketManagementFieldsProps) {
  const supported = supportsBucketManagement(region);
  // On the row rather than in a tooltip, so it reads without hovering, on touch screens too. The
  // region is picked just above, so "this region" names it.
  const unsupportedBadge = 'Not in this region';
  // A bucket-configuration write exists only on a Forge gateway.
  const configSupported = supportsIamMethods(region);

  return (
    <>
      {/* List all buckets — always granted, not configurable. */}
      <CheckboxRow
        testId="permission-list-buckets"
        label="List all buckets"
        checked
        disabled
        badge="Always on"
      />

      {/* Bucket-info reads — selectable in every region, not region-gated. */}
      {BUCKET_INFO_PERMISSIONS.filter(mayGrant).map((permission: BucketInfoPermission) => {
        const meta = BUCKET_INFO_PERMISSION_LABELS[permission];
        return (
          <CheckboxRow
            key={permission}
            testId={`permission-${permission}`}
            label={meta.label}
            description={meta.description}
            checked={permissions.includes(permission)}
            onChange={() => onToggle(permission)}
          />
        );
      })}

      {BUCKET_PERMISSIONS.filter(mayGrant).map((permission: BucketPermission) => {
        const meta = BUCKET_PERMISSION_LABELS[permission];
        return (
          <CheckboxRow
            key={permission}
            testId={`permission-${permission}`}
            label={meta.label}
            description={meta.description}
            checked={supported && permissions.includes(permission)}
            disabled={!supported}
            badge={supported ? undefined : unsupportedBadge}
            onChange={() => onToggle(permission)}
          />
        );
      })}

      {BUCKET_CONFIG_PERMISSIONS.filter(mayGrant).map((permission: BucketConfigPermission) => {
        const meta = BUCKET_CONFIG_PERMISSION_LABELS[permission];
        return (
          <CheckboxRow
            key={permission}
            testId={`permission-${permission}`}
            label={meta.label}
            description={meta.description}
            checked={configSupported && permissions.includes(permission)}
            disabled={!configSupported}
            badge={configSupported ? undefined : unsupportedBadge}
            onChange={() => onToggle(permission)}
          />
        );
      })}
    </>
  );
}
