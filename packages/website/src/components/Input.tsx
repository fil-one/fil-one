import { Input as HeadlessInput, type InputProps as HeadlessInputProps } from '@headlessui/react';
import { clsx } from 'clsx';
import { type AccessibleControlName, warnIfUnnamedControl } from './accessible-control.js';
import type { Ref } from 'react';

/**
 * `md` is the form field. `sm` is toolbar chrome: shorter and quieter, for
 * filters that sit alongside content rather than inside a form. `lg` is for a
 * page-level form whose fields sit above a `lg` button, so the two share a height.
 */
export type InputSize = 'sm' | 'md' | 'lg';

const SIZES: Record<InputSize, string> = {
  sm: 'h-(--control-height-sm) px-2.5 text-ui',
  md: 'h-(--control-height-md) px-3 text-sm',
  lg: 'h-(--control-height-lg) px-4 text-sm',
};

type InputProps = {
  onChange: (value: string) => void;
  invalid?: boolean;
  inputSize?: InputSize;
  /**
   * Shows a value that is managed somewhere else: grey like a disabled field, but
   * in the normal text colour, and still focusable so it can be read and copied.
   */
  locked?: boolean;
  /** For a form that has to put focus back on the field it refused. */
  ref?: Ref<HTMLElement>;
} & Omit<HeadlessInputProps, 'onChange' | 'id' | 'aria-label' | 'aria-labelledby'> &
  AccessibleControlName;

export function Input({
  onChange,
  invalid,
  inputSize = 'md',
  locked = false,
  className,
  ref,
  ...rest
}: InputProps) {
  warnIfUnnamedControl('Input', rest.id ?? rest['aria-label']);
  return (
    // `invalid` rather than a hand-set `aria-invalid`: Headless UI owns that
    // attribute and writes its own value over anything passed in, so setting it
    // here left every invalid input announcing itself as valid. The same merge
    // owns `aria-describedby`, which is why the error message a field is
    // described by is registered through `FormField` rather than passed down.
    <HeadlessInput
      {...rest}
      readOnly={locked || rest.readOnly}
      ref={ref}
      invalid={invalid}
      onChange={(event) => onChange(event.target.value)}
      className={clsx(
        'block w-full rounded-md border text-(--color-text-base)',
        locked
          ? 'cursor-default bg-surface-muted'
          : 'bg-surface shadow-(--control-shadow-recessed)',
        SIZES[inputSize],
        'placeholder:text-(--input-placeholder-color)',
        'transition-colors',
        invalid
          ? 'border-red-400 focus-visible:outline-2 focus-visible:outline-red-500 focus-visible:outline-offset-0'
          : 'border-(--input-border-color) focus-visible:brand-outline',
        'disabled:cursor-not-allowed disabled:bg-surface-muted disabled:text-zinc-400 disabled:shadow-none',
        className,
      )}
    />
  );
}
