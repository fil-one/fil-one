import { clsx } from 'clsx';

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
};

/**
 * A row of mutually exclusive toggle buttons, such as the usage chart's
 * period. Promoted from the chart's private `PeriodToggle`, which lacked a
 * visible keyboard ring.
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
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-surface-muted p-0.5"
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
              selected
                ? 'bg-surface text-zinc-900 shadow-(--control-shadow-raised)'
                : 'text-zinc-500 hover:text-zinc-900',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
