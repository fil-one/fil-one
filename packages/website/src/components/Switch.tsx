import { Switch as HeadlessSwitch } from '@headlessui/react';
import clsx from 'clsx';
import { type AccessibleControlName, warnIfUnnamedControl } from './accessible-control.js';

type SwitchProps = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  'data-testid'?: string;
} & AccessibleControlName;
// No `aria-describedby`: Headless UI writes its own value over it. Describe a switch by
// putting it in a Headless UI `Field` beside a `Description`, as `ObjectSettingsFields` does.

export function Switch({ checked, onChange, disabled, ...passthroughProps }: SwitchProps) {
  warnIfUnnamedControl('Switch', passthroughProps.id ?? passthroughProps['aria-label']);
  return (
    <HeadlessSwitch
      {...passthroughProps}
      checked={checked}
      onChange={onChange}
      disabled={disabled}
      className={clsx(
        'relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:ring-offset-2',
        checked ? 'bg-brand-600' : 'bg-zinc-400/30',
        // A faint inner shadow sets the track into the surface for the thumb to ride in.
        'shadow-(--control-shadow-recessed)',
        // A variant, not a plain class beside cursor-pointer: two plain cursor classes win by
        // stylesheet order, which left a disabled switch showing the pointer hand.
        'data-disabled:cursor-not-allowed data-disabled:opacity-50',
      )}
    >
      <span
        className={clsx(
          'pointer-events-none inline-block size-4 rounded-full bg-surface shadow-sm ring-0 transition duration-200 ease-in-out',
          checked ? 'translate-x-4' : 'translate-x-0',
        )}
      />
    </HeadlessSwitch>
  );
}
