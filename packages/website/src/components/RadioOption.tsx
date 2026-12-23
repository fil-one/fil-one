import { clsx } from 'clsx';

type RadioOptionProps = {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  children: React.ReactNode;
  description?: string;
  testId?: string;
};

/**
 * One choice in a radio group: the control, its label and an optional line of
 * description, in a bordered row that is clickable all over. The console has no
 * bare radio, so every choice gets a target large enough for a finger.
 */
export function RadioOption({
  name,
  value,
  checked,
  onChange,
  children,
  description,
  testId,
}: RadioOptionProps) {
  return (
    <label
      data-testid={testId}
      className={clsx(
        'flex flex-1 cursor-pointer gap-2.5 rounded-lg border border-line px-4 py-3 transition-all hover:border-zinc-400 hover:bg-surface-hover has-[:checked]:border-brand-300 has-[:checked]:bg-brand-50',
        // With a description the radio sits on the title's line, so options of
        // different heights keep their titles level.
        description ? 'items-start' : 'items-center',
      )}
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <input
          type="radio"
          name={name}
          value={value}
          checked={checked}
          onChange={onChange}
          className="peer sr-only"
        />
        {/* The ring and the dot are drawn after the input, so its state can style them. */}
        <span className="absolute inset-0 rounded-full border border-line-strong bg-surface transition-colors peer-checked:border-brand-600 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand-600" />
        <span className="relative size-2 scale-0 rounded-full bg-brand-600 transition-transform peer-checked:scale-100" />
      </span>
      {description ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium text-zinc-900">{children}</span>
          <span className="text-meta leading-relaxed text-zinc-500">{description}</span>
        </div>
      ) : (
        <span className="text-xs font-normal text-zinc-900">{children}</span>
      )}
    </label>
  );
}
