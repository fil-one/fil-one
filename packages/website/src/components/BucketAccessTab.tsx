import { useState } from 'react';
import { PlusIcon } from '@phosphor-icons/react/dist/ssr';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import type { AccessKey, ListAccessKeysResponse, S3Region } from '@filone/shared';

import { apiRequest } from '../lib/api.js';
import { queryKeys } from '../lib/query-client.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { useKeyActionScope } from '../lib/use-key-scope.js';
import { RequirePermission } from './RequirePermission';
import { useToast } from './Toast';
import { AccessEndpointsCard } from './AccessEndpointsCard';
import { AccessKeysTable } from './AccessKeysTable';
import { Alert } from './Alert';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { Heading } from './Heading/Heading.js';
import { Spinner } from './Spinner';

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
  mayCreate,
  mayRevoke,
  onCreateOpen,
  onRequestDelete,
}: {
  accessKeys: AccessKey[];
  loading: boolean;
  failed: boolean;
  errorMessage: string | undefined;
  mayCreate: boolean;
  mayRevoke: (key: AccessKey) => boolean;
  onCreateOpen: () => void;
  onRequestDelete: (id: string) => void;
}) {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Spinner ariaLabel="Loading access keys" size={24} />
      </div>
    );
  }

  if (failed) {
    return (
      <Alert
        variant="red"
        description={errorMessage ?? 'Failed to load access keys for this bucket'}
      />
    );
  }

  return (
    <AccessKeysTable
      keys={accessKeys}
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
  );
}

export type BucketAccessTabProps = {
  bucketName: string;
  s3Endpoint: string;
  region: S3Region;
  accessKeys: AccessKey[];
  accessKeysLoading: boolean;
  /** True when the keys request failed — distinct from an empty bucket. */
  accessKeysError?: boolean;
  /** What went wrong, when the parent has a message worth showing. */
  accessKeysErrorMessage?: string;
  onCreateOpen: () => void;
};

export function BucketAccessTab({
  bucketName,
  s3Endpoint,
  region,
  accessKeys,
  accessKeysLoading,
  accessKeysError = false,
  accessKeysErrorMessage,
  onCreateOpen,
}: BucketAccessTabProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const mayCreate = useHasPermission('keys.create');
  const { mayRevoke } = useKeyActionScope();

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
      {/* API keys section */}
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
      </div>

      <KeysSection
        accessKeys={accessKeys}
        loading={accessKeysLoading}
        failed={accessKeysError}
        errorMessage={accessKeysErrorMessage}
        mayCreate={mayCreate}
        mayRevoke={mayRevoke}
        onCreateOpen={onCreateOpen}
        onRequestDelete={setConfirmDeleteKey}
      />

      {/* Access endpoints section */}
      <div className="mt-8">
        <AccessEndpointsCard
          s3Endpoint={s3Endpoint}
          s3Path={`s3://${bucketName}`}
          region={region}
        />
      </div>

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
