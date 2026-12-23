import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react/dist/ssr';

import { Button } from './Button';

export type ListingPagerProps = {
  /** One-based position of the page's first and last rows. */
  rangeStart: number;
  rangeEnd: number;
  /**
   * How many rows there are in all, when the source knows. A cursor-paged
   * listing does not, so it leaves this out and the label gives the range only.
   */
  total?: number;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  /** A page change is waiting on the server; both controls hold until it lands. */
  changing?: boolean;
  /** Names what is being paged, for the navigation landmark. */
  label: string;
};

/**
 * Previous and next for a list shown one page at a time, whether its source
 * hands out pages or the caller holds the whole list and slices it.
 *
 * There are no page numbers: a cursor-paged source such as an S3 listing knows
 * only whether a next page exists, so the label gives the rows on screen, and
 * the total only when the caller holds the whole list. Renders nothing when
 * everything fits on one page.
 */
export function ListingPager({
  rangeStart,
  rangeEnd,
  total,
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
  changing = false,
  label,
}: ListingPagerProps) {
  if (!hasPrevious && !hasNext) return null;

  return (
    <nav aria-label={label} className="mt-3 flex items-center justify-between gap-2">
      {/* Announced so a screen reader hears where Next or Previous landed. */}
      <p
        className="text-ui whitespace-nowrap tabular-nums text-zinc-500"
        aria-live="polite"
        data-testid="listing-pager-range"
      >
        {rangeEnd >= rangeStart
          ? `Showing ${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()}${
              total === undefined ? '' : ` of ${total.toLocaleString()}`
            }`
          : 'No rows on this page'}
      </p>
      <div className="flex items-center gap-2">
        <Button
          variant="tertiary"
          size="sm"
          icon={CaretLeftIcon}
          iconPosition="left"
          disabled={!hasPrevious || changing}
          onClick={onPrevious}
          data-testid="listing-pager-previous"
        >
          Previous
        </Button>
        <Button
          variant="tertiary"
          size="sm"
          icon={CaretRightIcon}
          iconPosition="right"
          disabled={!hasNext || changing}
          onClick={onNext}
          data-testid="listing-pager-next"
        >
          Next
        </Button>
      </div>
    </nav>
  );
}
