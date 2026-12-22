import { useState } from 'react';
import { PlusIcon } from '@phosphor-icons/react/dist/ssr';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import type { AccessKey, ListAccessKeysResponse, S3Region } from '@filone/shared';

import { sortAccessKeysNewestFirst } from '../lib/access-key-table.js';
import { apiRequest } from '../lib/api.js';
import { queryKeys } from '../lib/query-client.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { useKeyActionScope } from '../lib/use-key-scope.js';
import { RequirePermission } from './RequirePermission';
import { useToast } from './Toast';
import { AccessKeysTable } from './AccessKeysTable';
import { Alert } from './Alert';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { Heading } from './Heading/Heading.js';
import { ListingPager } from './ListingPager';
import { TableSkeleton, ACTIONS_COLUMN, type SkeletonColumn } from './Table/TableSkeleton';
import { useClientPages } from '../lib/use-client-pages.js';
import { useListingPageScroll } from '../lib/use-listing-page-scroll.js';

/** Enough rows to scan in one screen; a longer list pages under the table. */
export const KEYS_PAGE_SIZE = 25;

// Mirrors AccessKeysTable as this tab shows it (Name, Permissions, Status), at
// the same breakpoints, so the table keeps its columns when the keys arrive.
const SKELETON_COLUMNS: SkeletonColumn[] = [
  { label: 'Name' },
  { label: 'Permissions', className: 'hidden md:table-cell' },
  { label: 'Status', className: 'hidden sm:table-cell' },
  ACTIONS_COLUMN,
];

/**
 * The keys list in each of its three states.
 *
 * Loading, failed, and loaded are kept apart because two of them used to render
 * the same thing: a failed request came out as "No access keys yet", which is a
 * claim about the bucket rather than about the request.
 */
function KeysSection({
  accessKeys,
  loading,
  failed,
  errorMessage,
  onRetry,
  mayCreate,
  mayRevoke,
  onCreateOpen,
  onRequestDelete,
}: {
  accessKeys: AccessKey[];
  loading: boolean;
  failed: boolean;
  errorMessage: string | undefined;
  onRetry?: () => void;
  mayCreate: boolean;
  mayRevoke: (key: AccessKey) => boolean;
  onCreateOpen: () => void;
  onRequestDelete: (id: string) => void;
}) {
  const { pageItems, paging } = useClientPages(
    sortAccessKeysNewestFirst(accessKeys),
    KEYS_PAGE_SIZE,
  );
  const pageScroll = useListingPageScroll(paging);

  if (loading) {
    return <TableSkeleton columns={SKELETON_COLUMNS} rows={3} aria-label="Loading access keys" />;
  }

  if (failed) {
    // Same shape as the Objects tab's failed listing: what did not load, why,
    // and a way to ask again without reloading the page.
    return (
      <Alert
        variant="red"
        title="Keys did not load"
        description={errorMessage ?? 'Try again in a moment.'}
        action={
          onRetry && (
            <Button variant="tertiary" size="sm" onClick={onRetry}>
              Try again
            </Button>
          )
        }
      />
    );
  }

  return (
    // The scroll margin keeps the table's top clear of the mobile header when
    // Previous or Next brings it back into view.
    <div ref={pageScroll.listingRef} className="scroll-mt-16 lg:scroll-mt-4">
      <AccessKeysTable
        keys={pageItems}
        allKeys={accessKeys}
        showPermissions
        onDelete={async (id) => onRequestDelete(id)}
        canDelete={mayRevoke}
        onCreateOpen={mayCreate ? onCreateOpen : undefined}
        emptyTitle="No access keys yet"
        emptyDescription={
          mayCreate
            ? 'Create an access key to connect via the S3 API'
            : 'Keys with access to this bucket appear here'
        }
      />
      {pageScroll.paging && <ListingPager {...pageScroll.paging} label="Access key pages" />}
    </div>
  );
}

export type BucketAccessTabProps = {
  bucketName: string;
  region: S3Region;
  accessKeys: AccessKey[];
  accessKeysLoading: boolean;
  /** True when the keys request failed — distinct from an empty bucket. */
  accessKeysError?: boolean;
  /** What went wrong, when the parent has a message worth showing. */
  accessKeysErrorMessage?: string;
  /** Asks for the keys again after a failure. */
  onRetry?: () => void;
  onCreateOpen: () => void;
};

export function BucketAccessTab({
  bucketName,
  region,
  accessKeys,
  accessKeysLoading,
  accessKeysError = false,
  accessKeysErrorMessage,
  onRetry,
  onCreateOpen,
}: BucketAccessTabProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const mayCreate = useHasPermission('keys.create');
  const { mayRevoke } = useKeyActionScope();
  const isEmpty = !accessKeysLoading && !accessKeysError && accessKeys.length === 0;

  const deleteKeyMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/access-keys/${id}`, { method: 'DELETE' }),
    onSuccess: (_, id) => {
      queryClient.setQueryData<ListAccessKeysResponse>(
        queryKeys.bucketAccessKeys(bucketName, region),
        (old) => (old ? { keys: old.keys.filter((k) => k.id !== id) } : old),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.accessKeys });
      void queryClient.invalidateQueries({ queryKey: queryKeys.usage });
      toast.success('Access key deleted');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : 'Failed to delete key');
    },
  });

  async function confirmDeleteKeyAction() {
    if (!confirmDeleteKey) return;
    try {
      await deleteKeyMutation.mutateAsync(confirmDeleteKey);
    } catch {
      // error handled by mutation.onError
    }
  }

  return (
    <div className="mt-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        {/* `md` with a tight description gap: the shape every tab panel labels
            itself with. One step above body copy, so the title leads its
            description without competing with the page title above the tabs. */}
        <Heading
          tag="h2"
          size="md"
          className="gap-0.5"
          description="Keys with access to this bucket"
        >
          API keys
        </Heading>
        {/* Left out while the empty state offers the same action, so an empty
            bucket shows one way to create a key rather than two, and while the
            keys load, so it does not show and then leave on an empty bucket. */}
        {!accessKeysLoading && !isEmpty && (
          <RequirePermission permission="keys.create">
            <Button
              id="bucket-add-key-button"
              variant="ghost"
              size="sm"
              icon={PlusIcon}
              onClick={onCreateOpen}
            >
              Add key
            </Button>
          </RequirePermission>
        )}
      </div>

      <KeysSection
        accessKeys={accessKeys}
        loading={accessKeysLoading}
        failed={accessKeysError}
        errorMessage={accessKeysErrorMessage}
        onRetry={onRetry}
        mayCreate={mayCreate}
        mayRevoke={mayRevoke}
        onCreateOpen={onCreateOpen}
        onRequestDelete={setConfirmDeleteKey}
      />

      <ConfirmDialog
        open={confirmDeleteKey !== null}
        onClose={() => setConfirmDeleteKey(null)}
        onConfirm={confirmDeleteKeyAction}
        title="Delete access key"
        description="This access key will be permanently revoked. Any applications using it will lose access immediately."
        confirmLabel="Delete key"
      />
    </div>
  );
}
