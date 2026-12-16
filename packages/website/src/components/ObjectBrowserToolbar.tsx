import { useState } from 'react';

import type { ListingPagerProps } from './ListingPager';
import { SearchInput } from './SearchInput';
import { Spinner } from './Spinner';

export function PrefixBreadcrumb({
  bucketName,
  currentPrefix,
  onPrefixChange,
}: {
  bucketName: string;
  currentPrefix: string;
  onPrefixChange: (prefix: string) => void;
}) {
  const segments = currentPrefix.split('/').filter(Boolean);
  const crumbs = [
    { label: bucketName, prefix: '' },
    ...segments.map((segment, idx) => ({
      label: segment,
      prefix: segments.slice(0, idx + 1).join('/') + '/',
    })),
  ];

  // Styled as the page's own `Breadcrumb`: a crumb that leads somewhere is muted
  // and darkens on hover, the folder you are in is near-black, and nothing takes
  // the accent colour. Buttons rather than links, since a folder is a search
  // param on this page and changing it replaces the history entry.
  return (
    <nav aria-label="Folder" className="mb-4">
      <ol className="flex flex-wrap items-center gap-2 text-sm">
        {crumbs.map((crumb, idx) => {
          const isLast = idx === crumbs.length - 1;
          return (
            <li key={crumb.prefix} className="flex min-w-0 items-center gap-2">
              {idx > 0 && (
                <span aria-hidden="true" className="text-zinc-400 select-none">
                  /
                </span>
              )}
              {isLast ? (
                <span
                  className="truncate font-medium text-zinc-950"
                  aria-current="location"
                  title={crumb.label}
                >
                  {crumb.label}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onPrefixChange(crumb.prefix)}
                  title={crumb.label}
                  className="truncate rounded-md text-zinc-500 transition-colors duration-150 hover:text-zinc-950 focus-visible:brand-outline"
                >
                  {crumb.label}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/**
 * How many rows the listing has reached, for the toolbar. S3 gives no total for
 * a folder, so while more pages remain the count is a floor ("100+"), and it
 * becomes exact on the last page, once every row has been seen.
 */
export function describeListingCount({
  reached,
  hasMore,
  searching,
}: {
  reached: number;
  hasMore: boolean;
  searching: boolean;
}): string {
  const singular = reached === 1 && !hasMore;
  const noun = searching ? (singular ? 'match' : 'matches') : singular ? 'item' : 'items';
  return `${reached.toLocaleString()}${hasMore ? '+' : ''} ${noun}`;
}

/** Narrows the listing to names that start with what is typed, beside its count. */
export function ObjectSearchBar({
  search,
  listedSearch,
  place,
  onSearchChange,
  paging,
  rowCount,
}: {
  search: string;
  /** The search the rows on screen answered, which trails `search` until its listing arrives. */
  listedSearch: string;
  place: 'folder' | 'bucket';
  onSearchChange: (search: string) => void;
  paging?: Omit<ListingPagerProps, 'label'>;
  /**
   * Rows on this page, the count when the listing is not paged. Absent when the
   * listing failed, which leaves the count out rather than state a wrong one.
   */
  rowCount?: number;
}) {
  const settledCount =
    rowCount === undefined
      ? undefined
      : describeListingCount({
          reached: paging ? paging.rangeEnd : rowCount,
          hasMore: paging?.hasNext ?? false,
          // The rows' search, not the box's: typed text describes rows that
          // have not arrived yet.
          searching: listedSearch !== '',
        });
  // While a page or search loads, the listing reports no next page and the old
  // page's range, which would read as an exact total. The count holds at the
  // last one that described a settled listing until the new one arrives.
  // Updated during render, like `listedSearch`, so it never lags by a frame.
  const isChanging = paging?.changing ?? false;
  const [heldCount, setHeldCount] = useState(settledCount);
  if (!isChanging && heldCount !== settledCount) setHeldCount(settledCount);
  const count = rowCount === undefined ? undefined : isChanging ? heldCount : settledCount;
  // The rows on screen trail the box while the search waits out its debounce
  // or its listing, and through a page change. Without a sign the held rows
  // would read as the answer to what is typed.
  const isLoading = isChanging || search !== listedSearch;
  return (
    // Wraps rather than squeezes, like the other list toolbars: at 375px the
    // search takes the full width.
    <div className="mb-2.5 flex flex-wrap items-center gap-2">
      <SearchInput
        value={search}
        onChange={onSearchChange}
        // Says how it matches: S3 finds names by their start, not by any part
        // of them, and "Search objects" would promise the latter.
        placeholder="Name starts with…"
        aria-label={`Find objects in this ${place} by the start of their name`}
        className="w-full sm:w-64"
      />
      {/* Matches the buckets toolbar, which keeps its count at the row's end. */}
      {count !== undefined && (
        <p
          className="ml-auto flex items-center gap-1.5 text-xs text-zinc-500 tabular-nums"
          aria-live="polite"
        >
          {isLoading && (
            <Spinner size={12} ariaLabel="Loading objects" colorClassName="text-zinc-400" />
          )}
          {count}
        </p>
      )}
    </div>
  );
}
