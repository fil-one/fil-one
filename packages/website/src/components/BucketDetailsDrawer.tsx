import {
  formatBytes,
  getRegionLabel,
  getS3Endpoint,
  type BucketDetails,
  type S3Region,
} from '@filone/shared';

import { FILONE_STAGE } from '../env';
import { CopyButton } from './CopyButton';

import { Drawer, DrawerBody, DrawerFact, DrawerFacts, DrawerHeader, DrawerSection } from './Drawer';
import { RegionFlag } from './RegionFlag';
import { formatRetention } from '../lib/retention.js';
import { formatDate } from '../lib/time.js';

export type BucketDetailsDrawerProps = {
  bucket: BucketDetails;
  region: S3Region;
  /** From analytics; undefined while it loads and when it fails. */
  bytesUsed: number | undefined;
  /** Undefined until something has counted them, and when that fails. */
  objectCount: number | undefined;
  /** Undefined when the bucket list has no date for it; the row is then left out. */
  createdAt: string | undefined;
  onClose: () => void;
};

/**
 * Everything about one bucket that the page header leaves out, opened from the
 * info button beside its name.
 *
 * Read-only, with no actions: versioning, Object Lock and retention are chosen
 * when the bucket is created, and no screen or access key changes them
 * afterwards. So the panel states each one, with what it means in a tooltip,
 * and offers nothing that would suggest they can be changed.
 */
export function BucketDetailsDrawer({
  bucket,
  region,
  bytesUsed,
  objectCount,
  createdAt,
  onClose,
}: BucketDetailsDrawerProps) {
  const endpoint = getS3Endpoint(region, FILONE_STAGE);
  const retention = formatRetention(
    bucket.defaultRetention,
    bucket.retentionDuration,
    bucket.retentionDurationType,
  );

  return (
    <Drawer testId="bucket-details-drawer" onClose={onClose}>
      <DrawerHeader title={bucket.bucketName} subtitle="Bucket details" />
      <DrawerBody bands>
        <DrawerFacts testId="bucket-details-drawer-facts">
          <DrawerFact label="Region">
            <span className="flex min-w-0 items-center gap-2">
              {/* The name beside the flag already says where it is */}
              <span aria-hidden="true" className="flex">
                <RegionFlag region={region} />
              </span>
              {getRegionLabel(region)}
              {/* The code is what an S3 client asks for, so it is the part
                  that copies */}
              <span className="flex items-center gap-1 text-zinc-500">
                {region}
                <CopyInRow value={region} />
              </span>
            </span>
          </DrawerFact>
          <DrawerFact label="S3 endpoint">
            <CopyableValue value={endpoint} />
          </DrawerFact>
          <DrawerFact label="S3 path">
            <CopyableValue value={`s3://${bucket.bucketName}`} />
          </DrawerFact>
          <DrawerFact label="Objects">
            {objectCount === undefined ? 'Not available' : objectCount.toLocaleString()}
          </DrawerFact>
          <DrawerFact label="Storage used">
            {bytesUsed === undefined ? 'Not available' : formatBytes(bytesUsed)}
          </DrawerFact>
          {createdAt !== undefined && (
            <DrawerFact label="Created">{formatDate(createdAt)}</DrawerFact>
          )}
        </DrawerFacts>
        <DrawerSection title="Data protection" testId="data-protection">
          <DrawerFacts>
            <DrawerFact label="Versioning" help="Keeps multiple versions of each object.">
              {bucket.versioning ? 'Enabled' : 'Disabled'}
            </DrawerFact>
            <DrawerFact
              label="Object Lock"
              help="Prevents deletion or modification during a retention period."
            >
              {bucket.objectLockEnabled ? 'Enabled' : 'Disabled'}
            </DrawerFact>
            {/* "None" rather than "Disabled": retention holds a value
                ("Compliance · 30 days"), not an on/off state. */}
            <DrawerFact
              label="Retention"
              help="How long new objects stay protected from deletion or changes."
            >
              {retention ?? 'None'}
            </DrawerFact>
          </DrawerFacts>
        </DrawerSection>
      </DrawerBody>
    </Drawer>
  );
}

/**
 * A connection value shown as the access key ID is: mono a size down, since at
 * the same size its wider letters read larger than the text around it, on one
 * line with the full value in `title` and a copy button.
 */
function CopyableValue({ value }: { value: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="truncate font-mono text-xs" title={value}>
        {value}
      </span>
      <CopyInRow value={value} />
    </span>
  );
}

/** The button's negative margin keeps its row as tall as its text, like every other row. */
function CopyInRow({ value }: { value: string }) {
  return (
    <span className="-my-1 flex">
      <CopyButton value={value} />
    </span>
  );
}
