import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useEffect } from 'react';

import { useBusyModal } from './use-busy-modal.js';

const TIMING = { showAfterMs: 400, minVisibleMs: 700, slowAfterMs: 4000 };

/** Work that settles after `ms`, with `value`, or with `error` when given. */
function settleAfter(
  ms: number,
  { value = 'any-value', error }: { value?: string; error?: Error } = {},
) {
  return () =>
    new Promise<string>((resolve, reject) =>
      setTimeout(() => (error ? reject(error) : resolve(value)), ms),
    );
}

/**
 * The hook with a stand-in for the modal, which reports leaving the page `leaveMs` after it
 * is closed, as the real one does after its close transition. `null` never reports.
 */
function renderBusyModal(leaveMs: number | null = 150) {
  return renderHook(() => {
    const modal = useBusyModal(TIMING);
    const { open, onClosed } = modal;
    useEffect(() => {
      if (open || leaveMs === null) return;
      const timer = setTimeout(onClosed, leaveMs);
      return () => clearTimeout(timer);
    }, [open, onClosed]);
    return modal;
  });
}

/** Starts `work` and records when `run` settles, in milliseconds from the start. */
function start(run: ReturnType<typeof useBusyModal>['run'], work: () => Promise<string>) {
  const startedAt = Date.now();
  const outcome: { settledAfterMs?: number; value?: string; error?: unknown } = {};
  void run(work).then(
    (value) => Object.assign(outcome, { value, settledAfterMs: Date.now() - startedAt }),
    (error: unknown) => Object.assign(outcome, { error, settledAfterMs: Date.now() - startedAt }),
  );
  return outcome;
}

/**
 * Moves the clock a millisecond at a time, each in its own `act`, so the effects that a
 * render schedules (the stand-in modal reacting to `open`) run before the clock moves on.
 */
async function advance(ms: number) {
  for (let step = 0; step < ms; step++) {
    await act(() => vi.advanceTimersByTimeAsync(1));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useBusyModal', () => {
  it('settles with the work and never opens when the work finishes before 400ms', async () => {
    const { result } = renderBusyModal();
    const opened: boolean[] = [];

    const outcome = start(result.current.run, settleAfter(399));
    for (let ms = 0; ms < 500; ms += 50) {
      await advance(50);
      opened.push(result.current.open);
    }

    expect({ outcome, everOpened: opened.includes(true) }).toStrictEqual({
      outcome: { value: 'any-value', settledAfterMs: 399 },
      everOpened: false,
    });
  });

  it('opens when the work is still going at 400ms', async () => {
    const { result } = renderBusyModal();

    start(result.current.run, settleAfter(5_000));
    await advance(400);

    expect(result.current.open).toBe(true);
  });

  it('stays open for 700ms after opening when the work finishes sooner', async () => {
    const { result } = renderBusyModal();

    start(result.current.run, settleAfter(450));
    // Opened at 400ms, so 1,099ms is the last moment inside its 700ms
    await advance(1_099);

    expect(result.current.open).toBe(true);
  });

  it('settles once the modal has left the page, not when it starts closing', async () => {
    const { result } = renderBusyModal(150);

    const outcome = start(result.current.run, settleAfter(2_000));
    await advance(3_000);

    // Closed at 2,000ms and left the page at 2,150ms; the task the hook then waits, for the
    // dialog to hand focus back first, counts as one more millisecond under fake timers
    expect(outcome).toStrictEqual({ value: 'any-value', settledAfterMs: 2_151 });
  });

  it('settles a second after closing when the modal never reports leaving', async () => {
    const { result } = renderBusyModal(null);

    const outcome = start(result.current.run, settleAfter(2_000));
    await advance(4_000);

    expect(outcome).toStrictEqual({ value: 'any-value', settledAfterMs: 3_000 });
  });

  it('rejects with the work’s own error once the modal has left the page', async () => {
    const { result } = renderBusyModal(150);
    const error = new Error('any failure');

    const outcome = start(result.current.run, settleAfter(2_000, { error }));
    await advance(3_000);

    expect(outcome).toStrictEqual({ error, settledAfterMs: 2_151 });
  });

  it('settles without waiting for a close when the page is left while the modal is held open', async () => {
    const { result, unmount } = renderBusyModal();

    // Opens at 400ms and is held until 1,100ms; the page is left at 500ms
    const outcome = start(result.current.run, settleAfter(450));
    await advance(500);
    unmount();
    await advance(2_000);

    expect(outcome).toStrictEqual({ value: 'any-value', settledAfterMs: 1_100 });
  });

  it('turns slow at 4 seconds', async () => {
    const { result } = renderBusyModal();

    start(result.current.run, settleAfter(10_000));
    await advance(3_999);
    const slowBefore = result.current.slow;
    await advance(1);

    expect({ slowBefore, slowAt4s: result.current.slow }).toStrictEqual({
      slowBefore: false,
      slowAt4s: true,
    });
  });
});
