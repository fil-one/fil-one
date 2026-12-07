import { clsx } from 'clsx';

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  /** Shown instead of `label` below the `sm` breakpoint, where three full labels do not fit. */
  shortLabel?: string;
  /** Leading content, such as a region flag. */
  leading?: React.ReactNode;
};

/**
 * A row of mutually exclusive toggle buttons: the period on the usage chart,
 * the region on the connect card. Promoted from the usage chart's private
 * `PeriodToggle` so both read the same and both get a visible keyboard ring,
 * which the old toggle lacked.
 *
 * Plain buttons with `aria-pressed`, each its own tab stop, rather than a radio
 * group: a radio group promises arrow-key movement, and two or three options do
 * not need it.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-zinc-100 p-0.5"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={clsx(
              'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-meta font-medium whitespace-nowrap transition-colors duration-150 focus-visible:brand-outline',
              selected ? 'bg-white text-zinc-900 shadow-xs' : 'text-zinc-500 hover:text-zinc-900',
            )}
          >
            {option.leading}
            {option.shortLabel ? (
              <>
                <span className="sm:hidden">{option.shortLabel}</span>
                <span className="hidden sm:inline">{option.label}</span>
              </>
            ) : (
              option.label
            )}
          </button>
        );
      })}
    </div>
  );
}
