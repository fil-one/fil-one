import {
  Select as HeadlessSelect,
  type SelectProps as HeadlessSelectProps,
} from '@headlessui/react';
import { CaretDownIcon } from '@phosphor-icons/react/dist/ssr';
import { clsx } from 'clsx';
import { type AccessibleControlName, warnIfUnnamedControl } from './accessible-control.js';

import type { InputSize } from './Input';

/** Matches Input's sizes so a filter row lines up with its search field. */
const SIZES: Record<InputSize, { control: string; caret: { inset: string; size: number } }> = {
  sm: {
    control: 'h-(--control-height-sm) pr-7 pl-2.5 text-ui',
    caret: { inset: 'right-2', size: 12 },
  },
  md: {
    control: 'h-(--control-height-md) pr-9 pl-3 text-sm',
    caret: { inset: 'right-3', size: 14 },
  },
  lg: {
    control: 'h-(--control-height-lg) pr-10 pl-4 text-sm',
    caret: { inset: 'right-4', size: 14 },
  },
};

type SelectProps = {
  onChange: (value: string) => void;
  invalid?: boolean;
  /**
   * `sm` for a select set inside a dense surface — a table row, where a
   * full-height control competes with the text beside it. A prop rather than a
   * `className` override because the size classes cannot be overridden from
   * outside: `clsx` concatenates, and Tailwind orders `text-sm` after
   * `text-xs`, so the base size would win whatever a caller passed.
   */
  selectSize?: InputSize;
} & Omit<HeadlessSelectProps, 'onChange' | 'id' | 'aria-label' | 'aria-labelledby'> &
  AccessibleControlName;

export function Select({
  onChange,
  invalid,
  selectSize = 'md',
  className,
  children,
  ...rest
}: SelectProps) {
  warnIfUnnamedControl('Select', rest.id ?? rest['aria-label']);
  const { control, caret } = SIZES[selectSize];

  return (
    <div className="relative">
      <HeadlessSelect
        {...rest}
        invalid={invalid}
        onChange={(event) => onChange(event.target.value)}
        className={clsx(
          'flex w-full appearance-none rounded-md border bg-surface text-(--color-text-base) shadow-(--control-shadow-recessed)',
          control,
          'transition-colors',
          invalid
            ? 'border-red-400 focus-visible:outline-2 focus-visible:outline-red-500 focus-visible:outline-offset-0'
            : 'border-(--input-border-color) focus-visible:brand-outline',
          'disabled:cursor-not-allowed disabled:bg-surface-muted disabled:text-zinc-400 disabled:shadow-none',
          className,
        )}
      >
        {children}
      </HeadlessSelect>
      <span
        className={clsx(
          'pointer-events-none absolute inset-y-0 flex items-center text-zinc-400',
          caret.inset,
        )}
      >
        <CaretDownIcon size={caret.size} weight="bold" />
      </span>
    </div>
  );
}
