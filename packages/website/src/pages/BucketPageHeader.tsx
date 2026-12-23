import { useState } from 'react';
import { CloudArrowUpIcon, InfoIcon, TrashIcon } from '@phosphor-icons/react/dist/ssr';

import { formatBytes, type BucketDetails, type S3Region } from '@filone/shared';

import { BucketActionMenu, type BucketAction } from '../components/BucketActionMenu';
import { BucketDetailsDrawer } from '../components/BucketDetailsDrawer';
import { Button } from '../components/Button';
import { useEmptyBucketAction } from '../components/EmptyBucketAction';
import { Heading } from '../components/Heading/Heading';
import { IconButton } from '../components/IconButton';
import { useBucketCreationDate } from '../lib/use-bucket-creation-date.js';

export type BucketPageHeaderProps = {
  bucketName: string;
  /** Null until the bucket's metadata arrives; its details wait for it. */
  bucket: BucketDetails | null;
  region: S3Region;
  /** From analytics; undefined until it answers. */
  bytesUsed: number | undefined;
  /** The count on the Objects tab, so the details agree with it. */
  objectCount: number | undefined;
  /** From analytics, the whole bucket's count: Empty bucket's progress target. */
  totalObjectCount: number | undefined;
  hasObjects: boolean;
  mayDelete: boolean;
  mayUpload: boolean;
  onEmptied: () => void;
  onUpload: () => void;
};

/**
 * The bucket's name, where it lives and how much it holds, and what can be done
 * to it.
 *
 * The settings fixed at creation (versioning, Object Lock, retention) are not
 * shown here: they change nothing about uploading, browsing or deleting on this
 * screen, and the object panel states an object's own lock where it matters. The
 * info button beside the name opens them, read-only, with what each one means.
 *
 * Actions sit on the right: Upload as the one button, and the rare, destructive
 * Empty bucket a deliberate step away in the menu. Each goes with its
 * permission, and both wait for objects: an empty bucket carries its upload in
 * the empty state, so two identical primary actions never compete, and has
 * nothing to empty.
 */
export function BucketPageHeader({
  bucketName,
  bucket,
  region,
  bytesUsed,
  objectCount,
  totalObjectCount,
  hasObjects,
  mayDelete,
  mayUpload,
  onEmptied,
  onUpload,
}: BucketPageHeaderProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Only the details show the date, so a page opened by its link does not list
  // every bucket until somebody asks for them.
  const createdAt = useBucketCreationDate(bucketName, region, { enabled: detailsOpen });
  const emptyBucket = useEmptyBucketAction({
    bucketName,
    region,
    mayDelete,
    totalObjectCount,
    onFinished: onEmptied,
  });
  const menuActions: BucketAction[] =
    hasObjects && mayDelete
      ? [{ label: 'Empty bucket', icon: TrashIcon, onSelect: emptyBucket.open }]
      : [];

  return (
    // Stacked on a phone, the actions under the name: side by side, a long
    // name was squeezed to a few characters a line beside the buttons.
    <div className="mt-4 mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0">
        {/* The name and its button flow as one line of text, so on a name long
            enough to wrap the button follows the last character rather than
            drifting to the far edge. Bucket names have no spaces, so they
            break anywhere. The line is 32px, the height of the buttons on the
            right, so the two rows share a centre. The button sits in a box
            exactly one line tall, aligned to the top of the line: set on the
            text's baseline instead, it stretched the line by 4px. The line
            takes the heading's size too, so the two share one baseline. */}
        <div className="text-xl leading-8 wrap-anywhere">
          <Heading id="bucket-detail-heading" tag="h1" size="xl" className="inline leading-8">
            {bucketName}
          </Heading>
          <span className="ml-1 inline-flex h-8 items-center align-top">
            <IconButton
              icon={InfoIcon}
              aria-label="Bucket details"
              aria-haspopup="dialog"
              tooltip="Bucket details"
              tooltipSide="bottom"
              data-testid="bucket-details-button"
              // A block, so the line height it inherits from the heading
              // cannot set it on a baseline inside the tooltip's wrapper.
              className="block"
              // Waits for the metadata the panel states, rather than opening
              // on nothing.
              disabled={!bucket}
              onClick={() => setDetailsOpen(true)}
            />
          </span>
        </div>
        <p className="text-ui text-zinc-500">
          {region}
          {bytesUsed !== undefined && (
            <>
              <span aria-hidden="true" className="mx-1.5 text-zinc-300">
                ·
              </span>
              {formatBytes(bytesUsed)} used
            </>
          )}
        </p>
      </div>

      {((hasObjects && mayUpload) || menuActions.length > 0) && (
        <div className="flex shrink-0 items-center gap-2">
          {hasObjects && mayUpload && (
            <Button
              id="upload-object-button"
              variant="primary"
              size="sm"
              icon={CloudArrowUpIcon}
              iconPosition="left"
              onClick={onUpload}
            >
              Upload object
            </Button>
          )}
          {menuActions.length > 0 && <BucketActionMenu actions={menuActions} />}
        </div>
      )}
      {emptyBucket.dialog}

      {bucket && detailsOpen && (
        <BucketDetailsDrawer
          bucket={bucket}
          region={region}
          bytesUsed={bytesUsed}
          objectCount={objectCount}
          createdAt={createdAt}
          onClose={() => setDetailsOpen(false)}
        />
      )}
    </div>
  );
}
