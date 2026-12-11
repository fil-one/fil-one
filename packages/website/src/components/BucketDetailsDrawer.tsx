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

export type BucketDetailsDrawerProps = {
  bucket: BucketDetails;
  region: S3Region;
  /** From analytics; undefined until it answers. */
  bytesUsed: number | undefined;
  /** From analytics; undefined until it answers. */
  objectCount: number | undefined;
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
            <span className="flex items-center gap-2">
              {/* The name beside the flag already says where it is */}
              <span aria-hidden="true" className="flex">
                <RegionFlag region={region} />
              </span>
              {getRegionLabel(region)}
              <span className="text-zinc-500">{region}</span>
            </span>
          </DrawerFact>
          <DrawerFact label="S3 endpoint">
            {/* Shown as the access key ID is: mono a size down, since at the
                same size its wider letters read larger than the text around
                it, on one line with the full value in `title` and the copy
                button. The button's negative margin keeps this row as tall as
                its text, like every other row. */}
            <span className="flex min-w-0 items-center gap-1">
              <span className="truncate font-mono text-xs" title={endpoint}>
                {endpoint}
              </span>
              <span className="-my-1 flex">
                <CopyButton value={endpoint} />
              </span>
            </span>
          </DrawerFact>
          <DrawerFact label="Objects">
            {objectCount === undefined ? 'Not counted yet' : objectCount.toLocaleString()}
          </DrawerFact>
          <DrawerFact label="Storage used">
            {bytesUsed === undefined ? 'Not measured yet' : formatBytes(bytesUsed)}
          </DrawerFact>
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
