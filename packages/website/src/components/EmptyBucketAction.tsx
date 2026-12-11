import { useState } from 'react';

import type { BulkDeleteJob, S3Region } from '@filone/shared';

import { EmptyBucketDialog } from './EmptyBucketDialog';
import { useBulkDeleteJob } from '../lib/use-bulk-delete-job.js';

export type EmptyBucketActionOptions = {
  bucketName: string;
  region: S3Region;
  /** From analytics, so it covers the whole bucket rather than one listing page. */
  totalObjectCount?: number;
  onFinished?: (job: BulkDeleteJob) => void;
};

/**
 * The "empty bucket" action: a way to open its confirmation, and the dialog to
 * render. A hook rather than a button so the entry point can be a menu item;
 * the job state stays here either way, and the dialog renders in a portal, so
 * where the caller puts it does not matter.
 */
export function useEmptyBucketAction({
  bucketName,
  region,
  totalObjectCount,
  onFinished,
}: EmptyBucketActionOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const bulkDelete = useBulkDeleteJob({ bucketName, region, onFinished });

  return {
    open: () => setIsOpen(true),
    dialog: (
      <EmptyBucketDialog
        open={isOpen}
        onClose={() => {
          setIsOpen(false);
          bulkDelete.reset();
        }}
        bucketName={bucketName}
        totalObjectCount={totalObjectCount}
        onConfirm={() => void bulkDelete.start()}
        job={bulkDelete.job}
        starting={bulkDelete.starting}
        isRunning={bulkDelete.isRunning}
      />
    ),
  };
}
