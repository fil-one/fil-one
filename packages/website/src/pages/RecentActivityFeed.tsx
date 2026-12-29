import type { UseQueryResult } from '@tanstack/react-query';
import {
  ArchiveIcon,
  ClockCounterClockwiseIcon,
  FileIcon,
  KeyIcon,
  PlusIcon,
} from '@phosphor-icons/react/dist/ssr';
import type { Icon } from '@phosphor-icons/react';
import { AUDIT_RETENTION_DAYS, getActivityActionLabel } from '@filone/shared';
import type { RecentActivity, RecentActivityResponse } from '@filone/shared';

import { Alert } from '../components/Alert';
import { Button } from '../components/Button';
import { EmptyStateCard } from '../components/EmptyStateCard';
import { RequirePermission } from '../components/RequirePermission';
import { Skeleton } from '../components/Skeleton';
import { timeAgo } from '../lib/time.js';

/** How many events the dashboard's feed shows. */
export const ACTIVITY_LIMIT = 5;

/**
 * The body of the Recent Activity card: a skeleton while the feed loads, an
 * error when it fails, and otherwise the feed or its empty state. A failed or
 * loading feed must not read as "No recent activity", which would state as fact
 * that nothing happened.
 */
export function RecentActivityFeed({
  activityQuery,
  hasResources,
  quiet = false,
}: {
  activityQuery: UseQueryResult<RecentActivityResponse>;
  hasResources: boolean;
  /**
   * One plain line instead of the empty-state card, for when something else on
   * the page (the dashboard's setup card) already says what to do first.
   */
  quiet?: boolean;
}) {
  if (activityQuery.isPending) {
    return (
      <div role="status" aria-label="Loading recent activity" className="flex flex-col gap-2 p-4">
        {Array.from({ length: ACTIVITY_LIMIT }, (_, index) => (
          <Skeleton key={index} className="h-10" />
        ))}
      </div>
    );
  }

  // A failed refetch keeps the rows already loaded, so only a feed that never
  // loaded shows the error.
  if (!activityQuery.data) {
    return (
      <div className="p-4">
        <Alert
          variant="red"
          description="Failed to load recent activity"
          action={
            <Button variant="ghost" size="sm" onClick={() => void activityQuery.refetch()}>
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  const { activities } = activityQuery.data;
  if (activities.length === 0 && quiet) {
    return (
      <p className="px-4 py-6 text-center text-ui text-zinc-500">
        Bucket and key changes will appear here.
      </p>
    );
  }
  return (
    <>
      {activities.length === 0 && hasResources ? (
        // The feed holds the audit log's retention window, so an org whose
        // buckets and keys are all older than it has resources and no activity.
        <EmptyStateCard
          icon={ClockCounterClockwiseIcon}
          iconColor="grey"
          title="No recent activity"
          description={`Bucket and key changes from the last ${AUDIT_RETENTION_DAYS} days appear here`}
          bordered={false}
        />
      ) : activities.length === 0 ? (
        <EmptyStateCard
          icon={ClockCounterClockwiseIcon}
          iconColor="grey"
          title="No activity yet"
          description="Create a bucket to start storing objects"
          bordered={false}
        >
          <RequirePermission permission="buckets.create">
            <Button
              id="dashboard-create-bucket-button"
              variant="primary"
              icon={PlusIcon}
              href="/buckets/create"
            >
              Create bucket
            </Button>
          </RequirePermission>
        </EmptyStateCard>
      ) : (
        // Same row geometry as the Buckets card beside it (icon slot, name over
        // a meta line, time on the right), so the two lists line up row for row.
        <ul className="divide-y divide-line-subtle">
          {activities.map((activity) => {
            const { icon: Icon, noun } = RESOURCE_DISPLAY[activity.resourceType];
            return (
              <li key={activity.id} className="flex items-center gap-3 px-4 py-2.5">
                <Icon size={16} aria-hidden="true" className="shrink-0 text-zinc-400" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui font-medium text-zinc-900">
                    {activity.resourceName}
                  </p>
                  <p className="flex min-w-0 items-center gap-1 truncate text-meta text-zinc-500">
                    <span>{noun}</span>
                    <span aria-hidden="true">·</span>
                    <span>{getActivityLabel(activity)}</span>
                  </p>
                </div>
                <span className="shrink-0 text-meta text-zinc-500">
                  {timeAgo(activity.timestamp)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/**
 * What happened, under the resource's name. A bucket the console has no record
 * of creating says so, since the row names nobody and the audit page lacks it.
 */
function getActivityLabel(activity: RecentActivity): string {
  if (
    activity.resourceType === 'bucket' &&
    activity.action === 'bucket.created' &&
    activity.createdOutsideConsole
  ) {
    return 'Created outside the console';
  }
  return getActivityActionLabel(activity.action);
}

// Keyed by every resource type, so a new one fails to compile until it has a label
const RESOURCE_DISPLAY: Record<RecentActivity['resourceType'], { icon: Icon; noun: string }> = {
  bucket: { icon: ArchiveIcon, noun: 'Bucket' },
  object: { icon: FileIcon, noun: 'Object' },
  key: { icon: KeyIcon, noun: 'API key' },
};
