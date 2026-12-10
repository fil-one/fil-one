import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  ArrowsOutSimpleIcon,
  DownloadSimpleIcon,
  ExportIcon,
  FileDashedIcon,
  LinkIcon,
  TrashIcon,
} from '@phosphor-icons/react/dist/ssr';

import type { S3ObjectVersion, S3Region } from '@filone/shared';

import { Alert } from './Alert';
import { Badge } from './Badge';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { Drawer, DrawerBody, DrawerFooter, DrawerHeader } from './Drawer';
import { IconButton } from './IconButton';
import { EmptyStateCard } from './EmptyStateCard';
import { ObjectFacts } from './ObjectDetailsCard';
import {
  handleStepKey,
  SiblingSteps,
  trackSteps,
  type ObjectDrawerSiblings,
} from './ObjectDrawerSteps';
import { ObjectPreview, ObjectPreviewCard } from './ObjectPreview';
import { ShareObjectModal } from './ShareObjectModal';
import { useToast } from './Toast/index.js';
import { Tooltip } from './Tooltip';
import {
  getListedMetadata,
  isObjectNotFoundError,
  useObjectMetadata,
} from '../lib/object-metadata.js';
import { getObjectFileName, getPreviewKind } from '../lib/object-preview.js';
import {
  getDeleteCopy,
  MISSING_COPY,
  UNVERSIONED_ID,
  useObjectVersions,
} from '../lib/object-versions.js';
import { SHARE_UNAVAILABLE_TOOLTIP, useCanShareObjects } from '../lib/use-can-share-objects.js';
import { useHasPermission } from '../lib/use-permissions.js';
import { usePermittedDialog } from '../lib/use-permitted-dialog.js';

export type { ObjectDrawerSiblings };

export type ObjectDetailsDrawerProps = {
  bucketName: string;
  region: S3Region;
  objectKey: string;
  /** Set for an older version; absent for the object itself, its latest version. */
  versionId?: string;
  /** The object's row in the bucket listing, shown at once while its own details load. */
  listed?: S3ObjectVersion;
  versioningEnabled: boolean;
  objectLockEnabled: boolean;
  siblings?: ObjectDrawerSiblings;
  onDownload: () => void;
  onDelete: () => Promise<void>;
  onClose: () => void;
};

/**
 * A quick look at one object without leaving the bucket: its preview, its facts
 * and the actions people open an object for. Expand opens the object page, which
 * adds what needs room (version history, the API access details).
 *
 * On the shared `Drawer`, so focus moves in when it opens, Escape and the
 * backdrop close it, and focus goes back to the row that opened it.
 */
export function ObjectDetailsDrawer(props: ObjectDetailsDrawerProps) {
  // The object on screen is announced only once the user has stepped away from
  // another one: opening the panel already reads its title. A step changes the
  // URL, and the new object's props arrive a render or more after it, so the
  // announcement waits for the key to differ from the one stepped from rather
  // than reading out the object being left.
  const [steppedFromKey, setSteppedFromKey] = useState<string>();
  const siblings =
    props.siblings && trackSteps(props.siblings, () => setSteppedFromKey(props.objectKey));
  const announceObject = steppedFromKey !== undefined && steppedFromKey !== props.objectKey;

  // Wider than the access key panel, so an image preview has room to read.
  // Focus starts on the panel itself, not its first button: those buttons show
  // a tooltip on focus, which would pop up on every open. Tab reaches them next.
  return (
    <Drawer
      testId="object-details-drawer"
      width="lg"
      focusPanel
      onClose={props.onClose}
      onKeyDown={(e, panel) => handleStepKey(e, panel, siblings)}
    >
      <DrawerContent {...props} siblings={siblings} announceObject={announceObject} />
    </Drawer>
  );
}

/**
 * The version ID the facts show: the one opened, or the latest's in a versioned
 * bucket. Never S3's "null", which names no version a reader can use.
 */
function getShownVersionId(
  versionId: string | undefined,
  versioningEnabled: boolean,
  listed: S3ObjectVersion | undefined,
): string | undefined {
  const shown = versionId ?? (versioningEnabled ? listed?.versionId : undefined);
  return shown === UNVERSIONED_ID ? undefined : shown || undefined;
}

function DrawerContent({
  bucketName,
  region,
  objectKey,
  versionId,
  listed,
  versioningEnabled,
  objectLockEnabled,
  siblings,
  onDownload,
  announceObject,
  onDelete,
}: ObjectDetailsDrawerProps & {
  /** Read the object out when it changes, for a screen reader user stepping. */
  announceObject: boolean;
}) {
  // A delete marker has no content, so S3 is not asked for any: it would answer
  // with an error, and with a different one in each region
  const isDeleteMarker = listed?.isDeleteMarker ?? false;
  const metadataQuery = useObjectMetadata(
    { bucketName, region, objectKey, versionId },
    { enabled: !isDeleteMarker },
  );
  const isGone = metadataQuery.isError && isObjectNotFoundError(metadataQuery.error);
  const hasNoContent = isDeleteMarker || isGone;
  const metadata = hasNoContent
    ? undefined
    : (metadataQuery.data ?? (listed && getListedMetadata(listed)));
  // Whether Delete removes data for good can turn on the key's history, as in a
  // bucket whose versioning was suspended. The listing's cache seeds it when it can.
  const versionsQuery = useObjectVersions(bucketName, region, objectKey);
  const mayDelete = useHasPermission('objects.delete');
  const canShare = useCanShareObjects();
  const [confirmDeleteOpen, setConfirmDeleteOpen] = usePermittedDialog(false, mayDelete);
  const [shareOpen, setShareOpen] = useState(false);

  const pageSearch = { key: objectKey, region, ...(versionId && { versionId }) };
  const pageHref = `/buckets/${encodeURIComponent(bucketName)}/objects?${new URLSearchParams(pageSearch).toString()}`;

  return (
    <>
      <ObjectDrawerHeader
        bucketName={bucketName}
        objectKey={objectKey}
        isOlderVersion={Boolean(versionId)}
        pageSearch={pageSearch}
        siblings={siblings}
        announceObject={announceObject}
      />
      <DrawerBody>
        {isDeleteMarker ? (
          <DeleteMarkerCard isVersion={Boolean(versionId)} />
        ) : isGone ? (
          <EmptyStateCard
            icon={FileDashedIcon}
            iconColor="grey"
            title={versionId ? 'This version no longer exists' : 'This object no longer exists'}
            description="It may have been deleted since the list loaded."
          />
        ) : (
          metadataQuery.isError && (
            <Alert
              variant="red"
              description={metadataQuery.error.message || 'Failed to load object details'}
            />
          )
        )}
        {metadata && (
          <>
            {/* The listing has no content type, so the preview waits for the
                  object's own details: guessing from the name alone could show
                  "No preview" for a page that has one, or fetch a binary as text */}
            {metadataQuery.data ? (
              <ObjectPreviewCard
                bucketName={bucketName}
                region={region}
                objectKey={objectKey}
                versionId={versionId}
                etag={metadata.etag}
                sizeBytes={metadata.sizeBytes}
                contentType={metadata.contentType}
                onDownload={onDownload}
              />
            ) : (
              !metadataQuery.isError && (
                <ObjectPreview state="loading" kind={getPreviewKind(objectKey) ?? 'image'} />
              )
            )}
            <ObjectFacts
              metadata={metadata}
              versionId={getShownVersionId(versionId, versioningEnabled, listed)}
              objectLockEnabled={objectLockEnabled}
              s3Uri={`s3://${bucketName}/${objectKey}`}
              pending={!metadataQuery.data}
            />
          </>
        )}
      </DrawerBody>
      {/* Left out when there is no content: nothing is left to download, share
          or delete. */}
      {!hasNoContent && (
        <ObjectDrawerActions
          consoleLink={new URL(pageHref, window.location.origin).toString()}
          isVersion={Boolean(versionId)}
          canShare={canShare}
          mayDelete={mayDelete}
          onDownload={onDownload}
          onShare={() => setShareOpen(true)}
          onDelete={() => setConfirmDeleteOpen(true)}
        />
      )}

      <ShareObjectModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        bucketName={bucketName}
        region={region}
        objectKey={objectKey}
        versionId={versionId}
      />
      <ConfirmDialog
        open={confirmDeleteOpen}
        onClose={() => setConfirmDeleteOpen(false)}
        onConfirm={onDelete}
        {...getDeleteCopy({
          versionId,
          isVersioned: versioningEnabled,
          versions: versionsQuery.data,
        })}
      />
    </>
  );
}

/**
 * In place of the preview and facts when the row opened is a delete marker: the
 * object's own row when it was deleted, or an older marker in its history. Its
 * versions are on the object page, which Expand opens.
 */
function DeleteMarkerCard({ isVersion }: { isVersion: boolean }) {
  const copy = isVersion
    ? MISSING_COPY['delete-marker']
    : { ...MISSING_COPY.deleted, description: 'Open the full page to see its version history.' };
  return (
    <EmptyStateCard
      icon={TrashIcon}
      iconColor="grey"
      title={copy.title}
      description={copy.description}
    />
  );
}

function ObjectDrawerHeader({
  bucketName,
  objectKey,
  isOlderVersion,
  pageSearch,
  siblings,
  announceObject,
}: {
  bucketName: string;
  objectKey: string;
  isOlderVersion: boolean;
  pageSearch: { key: string; region: S3Region; versionId?: string };
  siblings?: ObjectDrawerSiblings;
  announceObject: boolean;
}) {
  const fileName = getObjectFileName(objectKey);
  const folder = objectKey.slice(0, objectKey.length - fileName.length);
  return (
    <DrawerHeader
      title={fileName}
      subtitle={
        (folder || isOlderVersion) && (
          <>
            {isOlderVersion && (
              <Badge color="grey" size="sm">
                Older version
              </Badge>
            )}
            {folder && (
              <span className="truncate font-mono" title={folder}>
                {folder}
              </span>
            )}
          </>
        )
      }
      actions={
        <>
          {siblings && (
            <SiblingSteps
              siblings={siblings}
              announcement={
                announceObject ? `${fileName}, ${siblings.position} of ${siblings.total}` : ''
              }
            />
          )}
          <Tooltip content="Open full page" side="bottom">
            <Link
              to="/buckets/$bucketName/objects"
              params={{ bucketName }}
              search={pageSearch}
              data-testid="object-details-drawer-expand"
              aria-label="Open full page"
              className="block rounded-md p-1.5 text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-700 focus-visible:brand-outline"
            >
              <ArrowsOutSimpleIcon size={18} aria-hidden="true" />
            </Link>
          </Tooltip>
        </>
      }
    />
  );
}

/**
 * Every action on show, with room to spare in the panel, laid out as
 * `DrawerFooter` lays out every drawer's: Download, the reason most people open
 * a file, ends the row with Share beside it, and the icon-only actions sit at
 * the other end. The object page keeps its ⋯ menu, where the header has less room.
 */
function ObjectDrawerActions({
  consoleLink,
  isVersion,
  canShare,
  mayDelete,
  onDownload,
  onShare,
  onDelete,
}: {
  consoleLink: string;
  /** True for an older version, so Delete names what it removes. */
  isVersion: boolean;
  canShare: boolean;
  mayDelete: boolean;
  onDownload: () => void;
  onShare: () => void;
  onDelete: () => void;
}) {
  const { toast } = useToast();
  async function copyConsoleLink() {
    try {
      await navigator.clipboard.writeText(consoleLink);
      toast.success('Console link copied');
    } catch (err) {
      console.error('Failed to copy to clipboard:', err);
      toast.error('Failed to copy to clipboard');
    }
  }

  const shareButton = (
    <Button variant="ghost" size="sm" icon={ExportIcon} disabled={!canShare} onClick={onShare}>
      Share
    </Button>
  );
  const deleteLabel = isVersion ? 'Delete version' : 'Delete object';
  return (
    <DrawerFooter
      start={
        <>
          {mayDelete && (
            <IconButton
              icon={TrashIcon}
              data-testid="object-details-drawer-delete"
              aria-label={deleteLabel}
              tooltip={deleteLabel}
              className="hover:bg-red-50 hover:text-red-600 focus-visible:brand-outline"
              onClick={onDelete}
            />
          )}
          <IconButton
            icon={LinkIcon}
            data-testid="object-details-drawer-copy-link"
            aria-label="Copy console link"
            tooltip="Copy console link"
            className="focus-visible:brand-outline"
            onClick={() => void copyConsoleLink()}
          />
        </>
      }
      end={
        <>
          {canShare ? (
            shareButton
          ) : (
            <Tooltip content={SHARE_UNAVAILABLE_TOOLTIP}>{shareButton}</Tooltip>
          )}
          <Button variant="primary" size="sm" icon={DownloadSimpleIcon} onClick={onDownload}>
            Download
          </Button>
        </>
      }
    />
  );
}
