import { Fragment, useState } from 'react';
import { ArrowsClockwiseIcon, TrashIcon } from '@phosphor-icons/react/dist/ssr';

import { Link } from '@tanstack/react-router';

import type { AccessKey, GranularPermission, ServiceAccessKey } from '@filone/shared';
import {
  BUCKET_CONFIG_PERMISSION_LABELS,
  BUCKET_INFO_PERMISSION_LABELS,
  BUCKET_PERMISSION_LABELS,
  GRANULAR_PERMISSION_LABELS,
  GRANULAR_PERMISSION_MAP,
  S3_REGION,
  getRegionLabel,
  isBucketConfigPermission,
  isBucketInfoPermission,
  isBucketPermission,
} from '@filone/shared';

import { KeyStatus } from './AccessKeyCells';
import { Button } from './Button';
import { CopyButton } from './CopyButton';
import {
  Drawer,
  DrawerBody,
  DrawerFact,
  DrawerFacts,
  DrawerFooter,
  DrawerHeader,
  DrawerSection,
} from './Drawer';
import { IconButton } from './IconButton';
import { RegionFlag } from './RegionFlag';
import { PERMISSION_OPTIONS } from '../lib/access-key-permission-options.js';
import { formatCalendarDate, formatDate } from '../lib/time.js';

type Person = { name: string; email?: string };

export type AccessKeyDetailsDrawerProps = {
  accessKey: AccessKey;
  onClose: () => void;
  /** Resolves a user id to a person; omitted, the drawer names nobody. */
  creatorFor?: (userId: string) => Person | undefined;
  /** Present only when the caller may rotate this key, as in the row's menu. */
  onRotate?: () => void;
  /** Present only when the caller may delete this key, as in the row's menu. */
  onDelete?: () => void;
  /**
   * Whether each bucket name links to its page. Off where the drawer opens on a
   * bucket's own page, which would only link to itself.
   */
  linkBuckets?: boolean;
};

/**
 * Everything about one key. The table keeps what is worth comparing across
 * rows; the rest (the full bucket list, every permission, who created it and
 * when) lives here.
 *
 * On the shared `Drawer`, so focus moves in when it opens, Tab stays inside,
 * Escape and the backdrop close it, and focus goes back to the row that opened it.
 */
export function AccessKeyDetailsDrawer({
  accessKey,
  onClose,
  creatorFor,
  onRotate,
  onDelete,
  linkBuckets = false,
}: AccessKeyDetailsDrawerProps) {
  return (
    <Drawer testId="access-key-details-drawer" onClose={onClose}>
      <DrawerHeader
        title={accessKey.keyName}
        subtitle={
          // One line, as in the table: wrapped, a long ID turned the header into
          // a block of characters. `title` and the copy button keep the full value.
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-mono" title={accessKey.accessKeyId}>
              {accessKey.accessKeyId}
            </span>
            <CopyButton value={accessKey.accessKeyId} />
          </span>
        }
      />
      {/* Facts, buckets and permissions each sit in a band of their own,
          divided by the same full-width hairline as the header above them. */}
      <DrawerBody bands>
        <KeyFacts accessKey={accessKey} creatorFor={creatorFor} />
        <BucketsSection accessKey={accessKey} linkBuckets={linkBuckets} />
        {accessKey.type === 'principal' ? (
          <DrawerSection title="Permissions" testId="follows-bucket-policy">
            <p className="text-zinc-500">
              This key acts as its owner. Each bucket&apos;s policy decides what it can reach.
            </p>
          </DrawerSection>
        ) : (
          <ServiceKeyPermissions accessKey={accessKey} />
        )}
      </DrawerBody>
      {(onRotate || onDelete) && <KeyActions onRotate={onRotate} onDelete={onDelete} />}
    </Drawer>
  );
}

/**
 * The key's actions, laid out as every drawer's are: Delete as a grey icon at
 * the start, red only on hover, so it is never beside the button being reached
 * for; Rotate labelled at the end. Each closes the drawer first, as the row's
 * menu does, so the confirmation opens over the table.
 */
function KeyActions({ onRotate, onDelete }: { onRotate?: () => void; onDelete?: () => void }) {
  return (
    <DrawerFooter
      start={
        onDelete && (
          <IconButton
            icon={TrashIcon}
            data-testid="access-key-details-drawer-delete"
            aria-label="Delete key"
            tooltip="Delete key"
            className="hover:bg-red-50 hover:text-red-600 focus-visible:brand-outline"
            onClick={onDelete}
          />
        )
      }
      end={
        onRotate && (
          <Button variant="ghost" size="sm" icon={ArrowsClockwiseIcon} onClick={onRotate}>
            Rotate key
          </Button>
        )
      }
    />
  );
}

/** The key's facts as label and value pairs, one per line. */
function KeyFacts({
  accessKey,
  creatorFor,
}: {
  accessKey: AccessKey;
  creatorFor?: (userId: string) => Person | undefined;
}) {
  const creator = accessKey.createdBy ? creatorFor?.(accessKey.createdBy) : undefined;
  const rotator = accessKey.rotatedBy ? creatorFor?.(accessKey.rotatedBy) : undefined;
  return (
    <DrawerFacts testId="access-key-details-facts">
      <DrawerFact label="Status">
        <KeyStatus accessKey={accessKey} />
      </DrawerFact>
      {/* The dates sit together under the status they explain. "Expired" for a
          date already passed, so the label agrees with the status above it. */}
      <DrawerFact label={accessKey.status === 'expired' ? 'Expired' : 'Expires'}>
        {accessKey.expiresAt ? formatCalendarDate(accessKey.expiresAt) : 'Never'}
      </DrawerFact>
      <DrawerFact label="Created">
        {formatDate(accessKey.createdAt)}
        {creator && <span className="text-zinc-500"> by {creator.name}</span>}
      </DrawerFact>
      {accessKey.rotatedBy && (
        <DrawerFact label="Rotated">
          {accessKey.rotatedAt ? formatDate(accessKey.rotatedAt) : 'Yes'}
          {rotator && <span className="text-zinc-500"> by {rotator.name}</span>}
        </DrawerFact>
      )}
      <DrawerFact label="Type">
        {accessKey.type === 'principal' ? 'Personal' : 'Service'}
      </DrawerFact>
      {accessKey.regions.length > 0 && (
        <DrawerFact label={accessKey.regions.length > 1 ? 'Regions' : 'Region'}>
          <div className="flex flex-col gap-1">
            {accessKey.regions.map((region) => (
              <div key={region} className="flex items-center gap-2">
                <RegionFlag region={region} />
                <span>
                  {getRegionLabel(region)} <span className="text-zinc-500">{region}</span>
                </span>
              </div>
            ))}
          </div>
        </DrawerFact>
      )}
    </DrawerFacts>
  );
}

const BUCKETS_SHOWN_MAX = 5;

/**
 * Which buckets the key reaches, in a band of its own: a list, unlike the
 * single values in the facts above, and beside the permissions it scopes. A
 * scope (every bucket, or whatever bucket policies grant) is one muted line.
 */
function BucketsSection({
  accessKey,
  linkBuckets,
}: {
  accessKey: AccessKey;
  linkBuckets: boolean;
}) {
  const [showAll, setShowAll] = useState(false);

  if (accessKey.type === 'principal') {
    return (
      <DrawerSection title="Buckets" testId="buckets">
        <p className="text-zinc-500">
          Per bucket policy: any bucket whose policy grants its owner access.
        </p>
      </DrawerSection>
    );
  }
  if (accessKey.bucketScope === 'all') {
    return (
      <DrawerSection title="Buckets" testId="buckets">
        <p className="text-zinc-500">All buckets in this region</p>
      </DrawerSection>
    );
  }

  const buckets = accessKey.buckets ?? [];
  // The bucket list is addressed in one region; a key spanning several works
  // at each, so the first stands for the network here.
  const region = accessKey.regions[0] ?? S3_REGION;
  const shown = showAll ? buckets : buckets.slice(0, BUCKETS_SHOWN_MAX);
  return (
    <DrawerSection
      title={
        <>
          Buckets <span className="text-zinc-400 tabular-nums">{buckets.length}</span>
        </>
      }
      testId="buckets"
    >
      {buckets.length === 0 ? (
        <p className="text-zinc-500">None</p>
      ) : (
        <ul data-testid="access-key-details-buckets" className="flex flex-col gap-1.5">
          {shown.map((bucket) => (
            <li key={bucket} className="break-all">
              {linkBuckets ? (
                <Link
                  to="/buckets/$bucketName"
                  params={{ bucketName: bucket }}
                  search={{ region }}
                  className="rounded-md text-zinc-900 hover:text-brand-600 focus-visible:brand-outline"
                >
                  {bucket}
                </Link>
              ) : (
                <span className="text-zinc-900">{bucket}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {buckets.length > BUCKETS_SHOWN_MAX && (
        <button
          type="button"
          onClick={() => setShowAll((all) => !all)}
          className="mt-2 cursor-pointer rounded-md text-xs text-zinc-500 hover:text-zinc-900 focus-visible:brand-outline"
        >
          {showAll ? 'Show fewer' : `Show all ${buckets.length}`}
        </button>
      )}
    </DrawerSection>
  );
}

function PermissionList({ children }: { children: React.ReactNode }) {
  return <ul className="flex flex-col gap-2.5">{children}</ul>;
}

function ServiceKeyPermissions({ accessKey }: { accessKey: ServiceAccessKey }) {
  // PERMISSION_OPTIONS' order, not the array's: the create form always
  // presents Read/Write/List/Delete in that fixed order, and a key stores
  // whatever order they were toggled in, which is not a fact worth showing.
  const permissions = accessKey.permissions ?? [];
  const objectPermissions = PERMISSION_OPTIONS.filter((o) => permissions.includes(o.value));
  const bucketManagement = permissions.filter(isBucketPermission);
  const bucketInfo = permissions.filter(isBucketInfoPermission);
  const bucketConfig = permissions.filter(isBucketConfigPermission);
  const granularPermissions = accessKey.granularPermissions ?? [];

  return (
    <>
      {objectPermissions.length > 0 && (
        <DrawerSection title="Object permissions" testId="object">
          <PermissionList>
            {objectPermissions.map((option) => (
              <PermissionRow
                key={option.value}
                label={option.label}
                extras={GRANULAR_PERMISSION_MAP[option.value].filter((g) =>
                  granularPermissions.includes(g),
                )}
              />
            ))}
          </PermissionList>
        </DrawerSection>
      )}

      {(bucketManagement.length > 0 || bucketInfo.length > 0 || bucketConfig.length > 0) && (
        // Same section, same order as AccessKeyPermissionsFields: the
        // always-on fact first, then the bucket-info reads, then the
        // region-gated management writes, then the Forge-only configuration
        // writes. Two sections here would say this is a different taxonomy
        // from the one the key was built with, and it isn't.
        <DrawerSection title="Bucket management" testId="bucket-management">
          <PermissionList>
            <PermissionRow label="List all buckets" />
            {bucketInfo.map((permission) => (
              <PermissionRow
                key={permission}
                label={BUCKET_INFO_PERMISSION_LABELS[permission].label}
              />
            ))}
            {bucketManagement.map((permission) => (
              <PermissionRow key={permission} label={BUCKET_PERMISSION_LABELS[permission].label} />
            ))}
            {bucketConfig.map((permission) => (
              <PermissionRow
                key={permission}
                label={BUCKET_CONFIG_PERMISSION_LABELS[permission].label}
              />
            ))}
          </PermissionList>
        </DrawerSection>
      )}
    </>
  );
}

/**
 * One granted permission, with the extras it carries on a quieter line beneath.
 * Run together on one line, the two levels read as a single dense string and
 * wrapped raggedly. Only granted permissions are listed, so no check marks, and
 * the labels stand on their own without tooltips.
 */
function PermissionRow({ label, extras = [] }: { label: string; extras?: GranularPermission[] }) {
  return (
    <li>
      <p className="text-zinc-900">{label}</p>
      {extras.length > 0 && (
        // Each label is kept whole, so a long list wraps between permissions
        // rather than leaving the last word of one alone on a line.
        <p className="mt-0.5 text-xs text-zinc-500">
          {extras.map((extra, index) => (
            <Fragment key={extra}>
              {index > 0 && ', '}
              <span className="whitespace-nowrap">{GRANULAR_PERMISSION_LABELS[extra].label}</span>
            </Fragment>
          ))}
        </p>
      )}
    </li>
  );
}
