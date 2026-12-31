import { Badge } from './Badge.js';
import { Checkbox } from './Checkbox.js';
import { Tooltip } from './Tooltip.js';

export type CheckboxRowProps = {
  testId: string;
  label: string;
  /** Left out when the label already says it all. */
  description?: string;
  checked: boolean;
  disabled?: boolean;
  /** A short note beside the label, such as why the row cannot change. Seen without hovering. */
  badge?: string;
  /** Shown over the row; the reason it is disabled, when it is. */
  tooltip?: string;
  onChange?: () => void;
};

/** One option in a checklist: a checkbox, its name, and the line under it. */
export function CheckboxRow({
  testId,
  label,
  description,
  checked,
  disabled = false,
  badge,
  tooltip,
  onChange,
}: CheckboxRowProps) {
  // A `<label>` cannot reach the `<span role="checkbox">` Headless UI renders,
  // so the row toggles on its own click, and the checkbox keeps its click to
  // itself rather than toggling twice.
  const row = (
    <div
      data-testid={testId}
      className={
        'flex items-start gap-3 rounded-lg px-3 py-2 transition-colors duration-150 ' +
        (disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-surface-hover')
      }
      onClick={disabled ? undefined : onChange}
    >
      <Checkbox
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        onClick={(e) => e.stopPropagation()}
      />
      <div className="flex flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* Dimmed with the box, so a disabled row does not read as only half off. The badge
              stays at full strength: it is the reason, and has to be read. */}
          <span className={'text-xs font-medium text-zinc-900' + (disabled ? ' opacity-50' : '')}>
            {label}
          </span>
          {badge && (
            // Taller than the label's line; pulled in so the label stays level with the checkbox
            <Badge color="grey" size="xs" className="-my-0.5">
              {badge}
            </Badge>
          )}
        </div>
        {description && (
          <span className={'text-meta text-zinc-500' + (disabled ? ' opacity-50' : '')}>
            {description}
          </span>
        )}
      </div>
    </div>
  );

  if (!tooltip) return row;
  // `self-start` keeps the trigger as wide as the row's content, so the tooltip
  // opens beside the label rather than past the end of the whole list. Beside
  // rather than above, so it does not cover the row or heading over it.
  return (
    <Tooltip content={tooltip} side="right" className="self-start">
      {row}
    </Tooltip>
  );
}
