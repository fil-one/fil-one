import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useClientPages } from './use-client-pages.js';

/** `count` items numbered from 1, so a page's contents read as positions. */
function items(count: number) {
  return Array.from({ length: count }, (_, index) => index + 1);
}

describe('useClientPages', () => {
  it('shows the first page with a range, a total and only Next', () => {
    const { result } = renderHook(() => useClientPages(items(7), 3));

    expect(result.current).toMatchObject({
      pageItems: [1, 2, 3],
      paging: { rangeStart: 1, rangeEnd: 3, total: 7, hasPrevious: false, hasNext: true },
    });
  });

  it('shows the next page after Next', () => {
    const { result } = renderHook(() => useClientPages(items(7), 3));

    act(() => result.current.paging.onNext());

    expect(result.current.pageItems).toStrictEqual([4, 5, 6]);
  });

  it('returns to the page before after Previous', () => {
    const { result } = renderHook(() => useClientPages(items(7), 3));
    act(() => result.current.paging.onNext());

    act(() => result.current.paging.onPrevious());

    expect(result.current.pageItems).toStrictEqual([1, 2, 3]);
  });

  it('shows a short last page with no Next', () => {
    const { result } = renderHook(() => useClientPages(items(7), 3));

    act(() => result.current.paging.onNext());
    act(() => result.current.paging.onNext());

    expect(result.current).toMatchObject({
      pageItems: [7],
      paging: { rangeStart: 7, rangeEnd: 7, hasPrevious: true, hasNext: false },
    });
  });

  it('falls back to the page before when the last page empties', () => {
    const { result, rerender } = renderHook(({ list }) => useClientPages(list, 3), {
      initialProps: { list: items(7) },
    });
    act(() => result.current.paging.onNext());
    act(() => result.current.paging.onNext());

    // The only item on the third page is deleted.
    rerender({ list: items(6) });

    expect(result.current).toMatchObject({
      pageItems: [4, 5, 6],
      paging: { rangeStart: 4, rangeEnd: 6, hasNext: false },
    });
  });

  it('stays on the page shown when a list that shrank grows again', () => {
    const { result, rerender } = renderHook(({ list }) => useClientPages(list, 3), {
      initialProps: { list: items(7) },
    });
    act(() => result.current.paging.onNext());
    act(() => result.current.paging.onNext());
    // The third page empties, so the second shows
    rerender({ list: items(6) });

    rerender({ list: items(7) });

    expect(result.current.pageItems).toStrictEqual([4, 5, 6]);
  });

  it('offers neither direction when everything fits on one page', () => {
    const { result } = renderHook(() => useClientPages(items(3), 3));

    expect(result.current.paging).toMatchObject({ hasPrevious: false, hasNext: false });
  });
});

describe('useClientPages with a reset key', () => {
  it('returns to the first page when the reset key changes', () => {
    const { result, rerender } = renderHook(({ key }) => useClientPages(items(7), 3, key), {
      initialProps: { key: 'any-search' },
    });
    act(() => result.current.paging.onNext());

    rerender({ key: 'another-search' });

    expect(result.current).toMatchObject({
      pageItems: [1, 2, 3],
      paging: { rangeStart: 1, hasPrevious: false },
    });
  });

  it('returns to the first page when the reset key changes back to an earlier one', () => {
    const { result, rerender } = renderHook(({ key }) => useClientPages(items(7), 3, key), {
      initialProps: { key: 'any-search' },
    });
    act(() => result.current.paging.onNext());

    rerender({ key: 'another-search' });
    rerender({ key: 'any-search' });

    expect(result.current.pageItems).toStrictEqual([1, 2, 3]);
  });

  it('stays on its page while the reset key holds', () => {
    const { result, rerender } = renderHook(({ list }) => useClientPages(list, 3, 'any-search'), {
      initialProps: { list: items(7) },
    });
    act(() => result.current.paging.onNext());

    // A refetch hands back a new array holding the same rows.
    rerender({ list: items(7) });

    expect(result.current.pageItems).toStrictEqual([4, 5, 6]);
  });

  it('pages forward again after a reset', () => {
    const { result, rerender } = renderHook(({ key }) => useClientPages(items(7), 3, key), {
      initialProps: { key: 'any-search' },
    });
    act(() => result.current.paging.onNext());
    rerender({ key: 'another-search' });

    act(() => result.current.paging.onNext());

    expect(result.current.pageItems).toStrictEqual([4, 5, 6]);
  });
});
