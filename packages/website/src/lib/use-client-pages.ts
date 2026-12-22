import { useState } from 'react';

import type { ListingPagerProps } from '../components/ListingPager';

/**
 * Splits a list the browser already holds into pages, for `ListingPager`.
 *
 * For lists an API returns whole, such as a bucket's access keys. The page
 * index is clamped on every render rather than reset in an effect, so deleting
 * the last row of the last page lands on the page before it without a render
 * showing an empty table first.
 *
 * `resetKey` names what produced the list, such as the search, filters and
 * sort in a single string. When it changes, the first page shows again, in the
 * same render: a new search should open on its best matches, not on page 3 of
 * them. Leave it out for a list nothing on screen narrows or reorders.
 */
export function useClientPages<Item>(
  items: readonly Item[],
  pageSize: number,
  resetKey: string = '',
) {
  // The page is stored with the key it was chosen under. A new key sets it back
  // to the first page during this render, which React redoes before anything
  // shows, so the old page never appears under the new search. Putting an
  // earlier search back then also opens on page 1, not on its old page.
  const [chosen, setChosen] = useState({ page: 0, resetKey });
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = chosen.resetKey === resetKey ? Math.min(chosen.page, pageCount - 1) : 0;
  // The clamped page is stored too, so a list that shrank and then grew again stays on
  // the page shown rather than jumping back to the one chosen before it shrank.
  if (chosen.resetKey !== resetKey || chosen.page !== page) setChosen({ page, resetKey });
  const start = page * pageSize;
  const pageItems = items.slice(start, start + pageSize);

  const paging: Omit<ListingPagerProps, 'label'> = {
    rangeStart: start + 1,
    rangeEnd: start + pageItems.length,
    total: items.length,
    hasPrevious: page > 0,
    hasNext: page < pageCount - 1,
    onPrevious: () => setChosen({ page: Math.max(0, page - 1), resetKey }),
    onNext: () => setChosen({ page: Math.min(pageCount - 1, page + 1), resetKey }),
  };
  return { pageItems, paging };
}
