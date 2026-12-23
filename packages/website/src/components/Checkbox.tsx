import {
  Checkbox as HeadlessCheckbox,
  type CheckboxProps as HeadlessCheckboxProps,
} from '@headlessui/react';
import { CheckIcon, MinusIcon } from '@phosphor-icons/react/dist/ssr';
import clsx from 'clsx';

import { Icon } from './Icon';
import { warnIfUnnamedControl } from './accessible-control.js';

/**
 * Headless UI renders the checkbox as a `<span role="checkbox">`, which no
 * `<label>` can target, so the name has to come from `aria-label`.
 */
type CheckboxProps = Omit<
  HeadlessCheckboxProps,
  'children' | 'className' | 'id' | 'aria-label' | 'aria-labelledby'
> & { 'aria-label': string };

export function Checkbox(props: CheckboxProps) {
  warnIfUnnamedControl('Checkbox', props['aria-label']);
  return (
    <HeadlessCheckbox
      {...props}
      className="group inline-block cursor-pointer p-3 -m-3 focus-visible:outline-hidden"
    >
      <div
        className={clsx(
          'size-4 flex items-center justify-center rounded-sm border border-line-strong bg-surface p-0.5 text-white transition-colors',
          'group-data-checked:border-brand-600 group-data-checked:bg-brand-600',
          'group-data-indeterminate:border-brand-600 group-data-indeterminate:bg-brand-600',
          'hover:border-zinc-400 hover:bg-surface-hover',
          // A filled box darkens on hover like a filled button. Both filled states
          // need it: without the indeterminate pair the generic hover above wins,
          // and a partial select-all turned white with a white minus inside.
          'group-data-checked:hover:border-brand-700 group-data-checked:hover:bg-brand-700',
          'group-data-indeterminate:hover:border-brand-700 group-data-indeterminate:hover:bg-brand-700',
          // A disabled box keeps its resting look under the pointer.
          'group-data-disabled:hover:border-line-strong group-data-disabled:hover:bg-surface',
          'group-data-disabled:group-data-checked:hover:border-brand-600 group-data-disabled:group-data-checked:hover:bg-brand-600',
          'group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-brand-600',
          'group-data-disabled:cursor-not-allowed group-data-disabled:opacity-50',
        )}
      >
        <span className="invisible group-data-checked:visible group-data-indeterminate:hidden">
          <Icon component={CheckIcon} size={12} weight="bold" />
        </span>
        {/* Partly selected, as a select-all over a partial selection shows. */}
        <span className="hidden group-data-indeterminate:block">
          <Icon component={MinusIcon} size={12} weight="bold" />
        </span>
      </div>
    </HeadlessCheckbox>
  );
}
