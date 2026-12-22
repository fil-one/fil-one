import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clsx } from 'clsx';

export type TooltipSide = 'right' | 'top' | 'bottom' | 'left';

type TooltipProps = {
  children: React.ReactNode;
  content: React.ReactNode;
  side?: TooltipSide;
  className?: string;
  /**
   * Makes the trigger a tab stop, for when the wrapped content isn't focusable
   * on its own (plain text, an icon). Without it a keyboard user has no way to
   * reach the tooltip, so set it whenever the content isn't repeated elsewhere.
   */
  focusable?: boolean;
  /** Announced label for a `focusable` trigger. Defaults to the tooltip text. */
  label?: string;
};

type Rect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

// Clamp `value` into [min, max], preferring min when the box is wider/taller
// than the available space (max < min), so the clamp can't push it off-screen.
function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, Math.max(min, max)));
}

function computePosition(side: TooltipSide, trigger: Rect, tw: number, th: number) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 8;
  const inset = 8;
  let top = 0;
  let left = 0;

  if (side === 'bottom' || side === 'top') {
    const spaceBelow = vh - trigger.bottom;
    const spaceAbove = trigger.top;
    const useBottom = side === 'bottom' ? spaceBelow >= th + gap : spaceAbove < th + gap;
    top = useBottom ? trigger.bottom + gap : trigger.top - th - gap;
    left = trigger.left + trigger.width / 2 - tw / 2;
  } else {
    const spaceRight = vw - trigger.right;
    const spaceLeft = trigger.left;
    const useRight = side === 'right' ? spaceRight >= tw + gap : spaceLeft < tw + gap;
    left = useRight ? trigger.right + gap : trigger.left - tw - gap;
    top = trigger.top + trigger.height / 2 - th / 2;
  }

  // Clamp both axes so the tooltip stays within the viewport even when the
  // flip logic can't find room on either side (e.g. narrow viewports).
  left = clamp(left, inset, vw - inset - tw);
  top = clamp(top, inset, vh - inset - th);

  return { top, left };
}

/**
 * Shrinks a wrapped tooltip to its widest line. CSS sizes a box that wraps to
 * its max-width, not to the lines inside it, and `text-balance` then shortens
 * those lines, so without this a two-line hint sits in a box with an empty band
 * down its right side. A hint on one line already fits and is left alone.
 */
function fitToLines(tooltip: HTMLElement) {
  tooltip.style.width = '';
  const range = document.createRange();
  range.selectNodeContents(tooltip);
  // jsdom, which the unit tests run in, has no layout and leaves this out.
  if (typeof range.getClientRects !== 'function') return;
  const lines = [...range.getClientRects()];
  if (new Set(lines.map((line) => Math.round(line.top))).size < 2) return;
  const widest =
    Math.max(...lines.map((line) => line.right)) - Math.min(...lines.map((line) => line.left));
  const box = tooltip.getBoundingClientRect();
  const frame =
    box.width -
    tooltip.clientWidth +
    parseFloat(getComputedStyle(tooltip).paddingLeft) +
    parseFloat(getComputedStyle(tooltip).paddingRight);
  tooltip.style.width = `${Math.ceil(widest + frame)}px`;
}

export function Tooltip({
  children,
  content,
  side = 'right',
  className,
  focusable,
  label,
}: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!visible) return;

    const position = () => {
      if (!containerRef.current || !tooltipRef.current) return;
      const trigger = containerRef.current.getBoundingClientRect();
      const tooltip = tooltipRef.current;
      const { top, left } = computePosition(
        side,
        trigger,
        tooltip.offsetWidth,
        tooltip.offsetHeight,
      );
      tooltip.style.top = `${top}px`;
      tooltip.style.left = `${left}px`;
    };

    if (tooltipRef.current) fitToLines(tooltipRef.current);
    position();

    // The tooltip is fixed-positioned in a body portal, so it won't track the
    // trigger on its own. Reposition (rAF-throttled) while visible. Capture
    // phase catches scrolling of any ancestor container, not just the page.
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    };
    // Escape dismisses it without moving focus, which is what a keyboard user
    // expects of a tooltip that's covering something they want to read.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setVisible(false);
    };

    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [visible, side]);

  return (
    <div
      ref={containerRef}
      className={clsx(
        'relative inline-block',
        focusable && 'focus-visible:brand-outline',
        className,
      )}
      // React's onFocus/onBlur map to focusin/focusout, so a focusable child
      // surfaces the tooltip without the wrapper needing to be the tab stop.
      // Only for focus the browser would draw a ring for: a dialog closed with
      // the mouse hands focus back to the button that opened it, and a tooltip
      // there would stay up with the pointer elsewhere. A tap still opens it,
      // through the mouseenter that touch browsers send with one.
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={(event) => {
        if (event.target.matches(':focus-visible')) setVisible(true);
      }}
      onBlur={() => setVisible(false)}
      {...(focusable && {
        tabIndex: 0,
        role: 'note',
        'aria-label': label ?? (typeof content === 'string' ? content : undefined),
      })}
    >
      {children}
      {visible &&
        createPortal(
          <div
            ref={tooltipRef}
            role="tooltip"
            // `w-max` sizes the box to its content; the max-width is only a
            // readability cap so a long hint wraps instead of running edge to
            // edge. It's max-w-sm (384px) rather than a tighter value so a
            // one-sentence hint stays on a single line, and never wider than the
            // screen less the 8px inset on each side. `text-balance` evens out
            // the lines of the longer hints that do wrap, and `fitToLines`
            // shrinks the box to match them.
            className="pointer-events-none fixed z-50 w-max max-w-[min(var(--container-sm),calc(100vw-1rem))] whitespace-normal text-balance rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-zinc-900 shadow-md"
          >
            {content}
          </div>,
          document.body,
        )}
    </div>
  );
}
