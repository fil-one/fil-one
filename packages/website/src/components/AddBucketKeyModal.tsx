import { useState } from 'react';
import { LightbulbIcon } from '@phosphor-icons/react/dist/ssr';

import { useAccessKeyForm } from '../lib/use-access-key-form.js';
import { AccessKeyFormFields } from './AccessKeyFormFields.js';

import type { CreateAccessKeyResponse, S3Region } from '@filone/shared';

import { Button } from './Button.js';
import { Modal, ModalBody, ModalFooter, ModalHeader } from './Modal/index.js';
import { SaveCredentialsModal } from './SaveCredentialsModal.js';
import { SlowOperationIndicator } from './SlowOperationIndicator.js';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export type AddBucketKeyModalProps = {
  open: boolean;
  onClose: () => void;
  bucketName: string;
  region: S3Region;
  onKeyAdded: () => void;
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AddBucketKeyModal({
  open,
  onClose,
  bucketName,
  region,
  onKeyAdded,
}: AddBucketKeyModalProps) {
  const [credentials, setCredentials] = useState<{
    accessKeyId: string;
    secretAccessKey: string;
  } | null>(null);
  const form = useAccessKeyForm({
    defaultBucket: bucketName,
    region: region,
    onSuccess: (response: CreateAccessKeyResponse) => {
      setCredentials({
        accessKeyId: response.accessKeyId,
        secretAccessKey: response.secretAccessKey,
      });
      onKeyAdded();
    },
  });

  function handleClose() {
    form.reset();
    setCredentials(null);
    onClose();
  }

  if (credentials) {
    return <SaveCredentialsModal open={open} onDone={handleClose} credentials={credentials} />;
  }

  return (
    <Modal open={open} onClose={handleClose} size="lg" testId="add-bucket-key-modal">
      <ModalHeader onClose={handleClose}>Create API key for {bucketName}</ModalHeader>
      <ModalBody>
        {/* Side by side from sm up; below that the tips follow the form, which
            would otherwise be squeezed to a sliver at phone width. */}
        <div className="flex flex-col gap-6 sm:flex-row">
          {/* Left: form fields */}
          <div className="min-w-0 flex-1">
            <AccessKeyFormFields form={form} region={region} />
          </div>

          {/* Right: info panel */}
          <div className="w-full shrink-0 sm:w-56">
            <div className="rounded-lg border border-line bg-surface-subtle p-4">
              <div className="mb-3 flex items-center gap-2">
                <LightbulbIcon size={16} className="text-zinc-500" />
                <span className="text-xs font-medium uppercase tracking-wider text-zinc-500">
                  Good to know
                </span>
              </div>
              <div className="flex flex-col gap-4 text-xs text-zinc-600">
                <div>
                  <p className="mb-1 font-medium text-zinc-800">Keep your secret safe</p>
                  <p>
                    Anyone who has your secret access key can do everything this key is allowed to
                    do. Never share it with anyone, including support. Store it in a password
                    manager or secrets vault.
                  </p>
                </div>
                {form.keyType === 'principal' ? (
                  <div>
                    <p className="mb-1 font-medium text-zinc-800">Follows the bucket policies</p>
                    <p>
                      This key can do whatever each bucket's policy lets you do, and changes to a
                      policy reach it without reissuing it.
                    </p>
                  </div>
                ) : (
                  <div>
                    <p className="mb-1 font-medium text-zinc-800">Scope by bucket</p>
                    <p>
                      Restrict keys to specific buckets to follow the principle of least privilege.
                    </p>
                  </div>
                )}
                <div>
                  <p className="mb-1 font-medium text-zinc-800">Set an expiry</p>
                  <p>
                    Keys can be set to expire automatically. Use short-lived keys for temporary
                    access.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </ModalBody>
      <ModalFooter>
        <div className="flex flex-col gap-3">
          <div className="flex justify-end gap-2">
            <Button id="add-bucket-key-cancel-button" variant="ghost" onClick={handleClose}>
              Cancel
            </Button>
            <Button
              loading={form.creating}
              loadingLabel="Creating API key"
              id="add-bucket-key-submit-button"
              variant="primary"
              disabled={!form.canSubmit}
              onClick={form.handleSubmit}
            >
              Create API key
            </Button>
          </div>
          <SlowOperationIndicator isLoading={form.creating} operation="Creating access key" />
        </div>
      </ModalFooter>
    </Modal>
  );
}
