import type { BulkDeleteJob, S3Region } from '@filone/shared';

import { EmptyBucketDialog } from './EmptyBucketDialog';
import { useBulkDeleteJob } from '../lib/use-bulk-delete-job.js';
import { usePermittedDialog } from '../lib/use-permitted-dialog.js';

export type EmptyBucketActionOptions = {
  bucketName: string;
  region: S3Region;
  /** Losing this while the dialog is open closes it. */
  mayDelete: boolean;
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
  mayDelete,
  totalObjectCount,
  onFinished,
}: EmptyBucketActionOptions) {
  const [isOpen, setIsOpen] = usePermittedDialog(false, mayDelete);
  const bulkDelete = useBulkDeleteJob({ bucketName, region, onFinished });

  return {
    open: () => {
      // A job left over from a dialog that lost its permission would open this
      // one on its report instead of the confirmation.
      bulkDelete.reset();
      setIsOpen(true);
    },
    // Unmounted without the permission, so a bucket name typed before losing it
    // does not confirm a dialog opened after getting it back.
    dialog: mayDelete && (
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
