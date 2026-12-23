import { LockIcon } from '@phosphor-icons/react/dist/ssr';

import { formatBytes } from '@filone/shared';
import type { ObjectMetadataResponse } from '@filone/shared';

import { Badge } from './Badge';
import { Card } from './Card';
import { CopyButton } from './CopyButton';
import { Heading } from './Heading/Heading';
import { Skeleton } from './Skeleton';
import { isRetentionActive } from '../lib/object-metadata.js';
import { getFileTypeLabel } from '../lib/object-preview.js';
import { formatDate, formatDateTime, timeAgo } from '../lib/time.js';

const retentionDateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/** The date a retention lock lifts, e.g. "Mar 27, 2027". */
export function formatRetainUntil(retainUntilDate: string): string {
  return retentionDateFormat.format(new Date(retainUntilDate));
}

// Past this, "412d ago" says less than the date itself
const RELATIVE_DATE_MAX_DAYS = 30;

/**
 * When the object last changed, relative while that is the useful part ("3d
 * ago") and as a date after it. The exact timestamp is on hover either way.
 */
function formatModified(isoString: string): string {
  const days = (Date.now() - new Date(isoString).getTime()) / 86_400_000;
  return days < RELATIVE_DATE_MAX_DAYS ? timeAgo(isoString) : formatDate(isoString);
}

// User metadata the card shows under its own label, so it is left out of the rest
const NAMED_METADATA_KEYS = new Set(['tags', 'description']);

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** The object's facts in a card of their own, for the object page. */
export function ObjectDetailsCard(props: ObjectFactsProps) {
  return (
    <Card>
      <Heading tag="h2" size="sm" className="mb-4">
        Details
      </Heading>
      <ObjectFacts {...props} />
    </Card>
  );
}

export type ObjectFactsProps = {
  metadata: ObjectMetadataResponse;
  versionId?: string;
  /**
   * Whether the bucket has Object Lock. Without it no object can hold a
   * retention period, so the row would only ever say "None".
   */
  objectLockEnabled: boolean;
  /** Shown as a copyable row, the one place to copy it on the page and in the panel. */
  s3Uri: string;
  /**
   * True while `metadata` holds only what the bucket listing knows. Type and
   * retention then hold their place with a placeholder, and the facts the
   * listing cannot know appear when the object's own details arrive.
   */
  pending?: boolean;
};

/** The object's facts as label and value pairs, laid out as the access key drawer's are. */
export function ObjectFacts({
  metadata,
  versionId,
  objectLockEnabled,
  s3Uri,
  pending = false,
}: ObjectFactsProps) {
  // Strip surrounding quotes from ETag (S3 returns it wrapped in double-quotes).
  const etag = metadata.etag?.replace(/^"|"$/g, '');
  const tags = parseTags(metadata.metadata.tags);
  const customMetadata = Object.entries(metadata.metadata).filter(
    ([key]) => !NAMED_METADATA_KEYS.has(key),
  );

  // Three groups, as the access key drawer has bands: what the file is, the
  // values used to address it (copied, not read), and the rule that protects it.
  // The user's own metadata follows as a fourth. One wrapper, so a flex parent
  // spaces the facts as one block rather than adding its gap between groups.
  return (
    <div>
      <dl className={factGridClass}>
        <Fact label="Size">
          <span title={`${metadata.sizeBytes.toLocaleString()} bytes`}>
            {formatBytes(metadata.sizeBytes)}
          </span>
        </Fact>
        <Fact label="Type">
          {pending ? <FactSkeleton /> : <FileType contentType={metadata.contentType} />}
        </Fact>
        <Fact label="Last modified">
          <span title={formatDateTime(metadata.lastModified)}>
            {formatModified(metadata.lastModified)}
          </span>
        </Fact>
        {metadata.metadata.description && (
          <Fact label="Description">{metadata.metadata.description}</Fact>
        )}
        {/* Only when set: the console's upload never sends tags and nothing edits
            them, so for most objects the row could only ever say "None" */}
        {tags.length > 0 && (
          <Fact label="Tags">
            <span className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <Badge key={tag} color="grey" size="sm">
                  {tag}
                </Badge>
              ))}
            </span>
          </Fact>
        )}
      </dl>
      <dl data-testid="object-identifiers" className={`${groupClass} ${factGridClass}`}>
        <Fact label="S3 URI">
          <CopyableValue value={s3Uri} />
        </Fact>
        {versionId && (
          <Fact label="Version ID">
            <CopyableValue value={versionId} />
          </Fact>
        )}
        {etag && (
          <Fact label="ETag">
            <CopyableValue value={etag} />
          </Fact>
        )}
      </dl>
      {objectLockEnabled && (
        <dl data-testid="object-retention" className={`${groupClass} ${factGridClass}`}>
          <Fact label="Retention">
            {pending ? <FactSkeleton /> : <Retention retention={metadata.retention} />}
          </Fact>
        </dl>
      )}
      {/* The object's own x-amz-meta-* fields, apart from the facts above: their
          keys are the user's, stored lowercase by S3, so they are shown as keys
          (verbatim, in mono) rather than dressed up as labels. */}
      {customMetadata.length > 0 && (
        <div className={groupClass}>
          <Heading tag="h3" size="sm" className="mb-3 text-xs text-zinc-500">
            Custom metadata
          </Heading>
          <dl className={factGridClass}>
            {customMetadata.map(([key, value]) => (
              <Fact key={key} label={key} mono>
                <span className="break-all">{value}</span>
              </Fact>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

// Each group after the first, set off by the same hairline as the drawer's bands
const groupClass = 'mt-4 border-t border-line-subtle pt-4';

function FileType({ contentType }: { contentType?: string }) {
  if (!contentType) return <Muted>Unknown</Muted>;
  return <span title={contentType}>{getFileTypeLabel(contentType)}</span>;
}

function Retention({ retention }: { retention?: ObjectMetadataResponse['retention'] }) {
  if (!retention) return <Muted>None</Muted>;
  const mode = retention.mode === 'COMPLIANCE' ? 'Compliance' : 'Governance';
  // S3 keeps returning a retention setting after its date passes, when it no
  // longer holds anything back, so a lapsed one says so rather than read as a lock
  if (!isRetentionActive(retention)) {
    return (
      <Muted>
        {mode}, ended {formatRetainUntil(retention.retainUntilDate)}
      </Muted>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <LockIcon size={12} aria-hidden="true" className="text-zinc-500" />
      {mode}
      <span className="text-zinc-500">until {formatRetainUntil(retention.retainUntilDate)}</span>
    </span>
  );
}

// The height of a line of text-ui, so the row does not change height when the value lands
function FactSkeleton() {
  return <Skeleton className="h-4 w-24" />;
}

// A fixed label column, so every group of facts lines up as one table even
// though each is a list of its own. Fits "Last modified".
const factGridClass = 'grid grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-x-6 gap-y-3 text-ui';

function Fact({
  label,
  mono,
  children,
}: {
  label: string;
  /** For a key the user chose, shown verbatim rather than as one of the card's labels. */
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <>
      <dt className={mono ? 'font-mono text-xs break-all text-zinc-500' : 'text-zinc-500'}>
        {label}
      </dt>
      <dd className="min-w-0 text-zinc-900">{children}</dd>
    </>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <span className="text-zinc-500">{children}</span>;
}

/** A long identifier: one line, truncated, with the full value on hover and a copy button. */
function CopyableValue({ value }: { value: string }) {
  return (
    // -my-1 keeps the copy button from making this row taller than its neighbours
    <span className="-my-1 flex min-w-0 items-center gap-1">
      <span className="truncate font-mono text-xs text-zinc-700" title={value}>
        {value}
      </span>
      <CopyButton value={value} />
    </span>
  );
}
