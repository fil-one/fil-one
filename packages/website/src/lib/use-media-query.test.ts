import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useMediaQuery } from './use-media-query.js';

/**
 * A `matchMedia` whose answer the test flips, firing `change` like a resize
 * would. It exposes its listeners and how often one was added, so a test can
 * see the hook subscribe and clean up.
 */
function stubMatchMedia(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  const addEventListener = vi.fn((_: string, listener: () => void) => listeners.add(listener));
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return matches;
    },
    addEventListener,
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  return {
    listeners,
    addEventListener,
    setMatches: (next: boolean) => {
      matches = next;
      listeners.forEach((listener) => listener());
    },
  };
}

describe('useMediaQuery', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { matches: true, viewport: 'matches' },
    { matches: false, viewport: 'does not match' },
  ])('returns $matches when the viewport $viewport the query', ({ matches }) => {
    stubMatchMedia(matches);
    const { result } = renderHook(() => useMediaQuery('(any-query)'));
    expect(result.current).toBe(matches);
  });

  it('updates when the viewport starts matching the query', () => {
    const { setMatches } = stubMatchMedia(false);
    const { result } = renderHook(() => useMediaQuery('(any-query)'));
    act(() => setMatches(true));
    expect(result.current).toBe(true);
  });

  it('keeps one subscription across re-renders with the same query', () => {
    const { addEventListener } = stubMatchMedia(false);
    const { rerender } = renderHook(() => useMediaQuery('(any-query)'));
    rerender();
    rerender();
    expect(addEventListener).toHaveBeenCalledTimes(1);
  });

  it('removes its listener on unmount', () => {
    const { listeners } = stubMatchMedia(false);
    const { unmount } = renderHook(() => useMediaQuery('(any-query)'));
    unmount();
    expect([...listeners]).toStrictEqual([]);
  });

  it('returns false where matchMedia is missing', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { result } = renderHook(() => useMediaQuery('(any-query)'));
    expect(result.current).toBe(false);
  });
});
