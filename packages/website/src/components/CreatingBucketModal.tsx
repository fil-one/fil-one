import { useEffect, useRef } from 'react';
import { DialogTitle } from '@headlessui/react';
import { clsx } from 'clsx';

import { Modal } from './Modal';

// The bucket drawn wide enough at the bottom for two blocks side by side, with a third on top
const BUCKET_PATH = 'M2.25 4.5h13.5l-1.45 10.3a1.5 1.5 0 0 1-1.49 1.3H5.19a1.5 1.5 0 0 1-1.49-1.3z';
// Where each block comes to rest, in the order they drop
const BLOCK_POSITIONS = [
  { x: 5.3, y: 11.2 },
  { x: 9.3, y: 11.2 },
  { x: 7.3, y: 7.3 },
];

/** Blocks dropping into a bucket, drawn in lines; the motion lives in bucket-blocks.css. */
function BucketBlocks({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      aria-hidden="true"
      className="overflow-visible"
    >
      {BLOCK_POSITIONS.map(({ x, y }) => (
        <rect
          key={`${x}-${y}`}
          className="bucket-blocks-block"
          x={x}
          y={y}
          width={3.4}
          height={3.4}
          rx={0.7}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          // Kept at 1.5px however large the glyph is drawn, to match the icon set's weight
          vectorEffect="non-scaling-stroke"
        />
      ))}
      <path
        className="bucket-blocks-bucket"
        d={BUCKET_PATH}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/**
 * Reports when the modal's content leaves the page: after the close transition, in the same
 * commit in which the dialog hands focus back to whatever opened it.
 */
function UnmountSignal({ onUnmount }: { onUnmount?: () => void }) {
  const latest = useRef(onUnmount);
  latest.current = onUnmount;
  useEffect(() => () => latest.current?.(), []);
  return null;
}

export type CreatingBucketModalProps = {
  open: boolean;
  /** The create has taken longer than usual, so the modal says so. */
  slow: boolean;
  /** Runs once the modal has closed and left the page. */
  onClosed?: () => void;
};

const SLOW_MESSAGE = 'This is taking a little longer than usual.';

/**
 * Covers a bucket create that is slow enough to notice. There is nothing to cancel once
 * the request is out, so it has no close button and Escape or a click outside leave it open.
 */
export function CreatingBucketModal({ open, slow, onClosed }: CreatingBucketModalProps) {
  return (
    <Modal open={open} onClose={() => {}} size="sm">
      <UnmountSignal onUnmount={onClosed} />
      {/* Even padding around the icon and title, the usual content. The slow line sits in
          the bottom padding, so it never resizes the modal or unbalances it beforehand. */}
      <div className="flex flex-col items-center gap-4 px-12 py-16 text-center">
        <span className="flex size-16 items-center justify-center rounded-xl border border-brand-100 bg-brand-50 text-brand-600">
          <BucketBlocks size={40} />
        </span>
        <div className="relative">
          <DialogTitle as="p" className="text-sm font-medium text-zinc-900">
            Creating your bucket
          </DialogTitle>
          <p
            aria-hidden="true"
            className={clsx(
              'absolute top-full left-1/2 mt-1 w-max -translate-x-1/2 text-xs text-zinc-500 transition-opacity duration-200',
              slow ? 'opacity-100' : 'opacity-0',
            )}
          >
            {SLOW_MESSAGE}
          </p>
          {/* Announced once, when the wait turns slow; the visible line above is hidden from
              assistive tech because it is in the page from the start */}
          <span role="status" className="sr-only">
            {slow ? SLOW_MESSAGE : ''}
          </span>
        </div>
      </div>
    </Modal>
  );
}
