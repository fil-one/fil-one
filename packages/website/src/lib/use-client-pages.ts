import { useState } from 'react';

import type { ListingPagerProps } from '../components/ListingPager';

/**
 * Splits a list the browser already holds into pages, for `ListingPager`.
 *
 * For lists an API returns whole, such as a bucket's access keys. The page
 * index is clamped on every render rather than reset in an effect, so deleting
 * the last row of the last page lands on the page before it without a render
 * showing an empty table first.
 */
export function useClientPages<Item>(items: readonly Item[], pageSize: number) {
  const [requestedPage, setRequestedPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(requestedPage, pageCount - 1);
  // The clamped page is stored too, so a list that shrank and then grew again stays on
  // the page shown rather than jumping back to the one chosen before it shrank.
  if (page !== requestedPage) setRequestedPage(page);
  const start = page * pageSize;
  const pageItems = items.slice(start, start + pageSize);

  const paging: Omit<ListingPagerProps, 'label'> = {
    rangeStart: start + 1,
    rangeEnd: start + pageItems.length,
    total: items.length,
    hasPrevious: page > 0,
    hasNext: page < pageCount - 1,
    onPrevious: () => setRequestedPage(Math.max(0, page - 1)),
    onNext: () => setRequestedPage(Math.min(pageCount - 1, page + 1)),
  };
  return { pageItems, paging };
}
