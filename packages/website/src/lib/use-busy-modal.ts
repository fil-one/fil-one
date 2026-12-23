import { useCallback, useRef, useState } from 'react';

import { useIsMounted } from './use-is-mounted.js';

export interface BusyModalTiming {
  /** Work that finishes sooner than this never opens the modal, so a fast answer never flashes it. */
  showAfterMs: number;
  /** Once open, the modal stays at least this long, so it never blinks in and out. */
  minVisibleMs: number;
  /** After this long from the start, `slow` turns true so the modal can say why it is waiting. */
  slowAfterMs: number;
}

// The modal's close transition takes 150ms, and it leaves the page soon after. This is only a
// safety net: past it the caller goes on without hearing that the modal left, so a close
// that never reports back cannot leave the user stuck. It is set well clear of a normal
// close, because going on early lets the dialog take focus back afterwards.
const CLOSE_LIMIT_MS = 1000;

export function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * A modal that covers work only when the work is slow enough to notice.
 *
 * `run` resolves or rejects with the work's own result, and only once the modal is gone:
 * after it has left the page, which the modal reports through `onClosed`. Whatever the
 * caller does next (moving focus, leaving the page) is then not undone by the dialog handing
 * focus back as it unmounts. Work that answers before `showAfterMs` returns at once, with no
 * modal and no added wait.
 */
export function useBusyModal({ showAfterMs, minVisibleMs, slowAfterMs }: BusyModalTiming) {
  const [open, setOpen] = useState(false);
  const [slow, setSlow] = useState(false);
  const resolveClosed = useRef<(() => void) | null>(null);
  const isMounted = useIsMounted();

  /** For the modal's `onClosed`: it has left the page. */
  const onClosed = useCallback(() => {
    // The dialog hands focus back as it unmounts, in the same turn as this callback, so the
    // caller's next step waits a task for its own focus to land after that.
    setTimeout(() => {
      resolveClosed.current?.();
      resolveClosed.current = null;
    });
  }, []);

  const run = useCallback(
    async <T>(work: () => Promise<T>): Promise<T> => {
      let shownAt: number | null = null;
      const showTimer = setTimeout(() => {
        shownAt = Date.now();
        setOpen(true);
      }, showAfterMs);
      const slowTimer = setTimeout(() => setSlow(true), slowAfterMs);

      const outcome = await work().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      clearTimeout(showTimer);
      clearTimeout(slowTimer);

      if (shownAt !== null && isMounted()) {
        const hold = minVisibleMs - (Date.now() - shownAt);
        if (hold > 0) await wait(hold);
      }
      // Checked again after the hold: a page left meanwhile took the modal with it, so there
      // is no close left to wait for
      if (shownAt !== null && isMounted()) {
        const closed = new Promise<void>((resolve) => {
          resolveClosed.current = resolve;
        });
        setOpen(false);
        await Promise.race([closed, wait(CLOSE_LIMIT_MS)]);
        resolveClosed.current = null;
      }
      setSlow(false);

      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    },
    [isMounted, showAfterMs, minVisibleMs, slowAfterMs],
  );

  return { open, slow, onClosed, run };
}
