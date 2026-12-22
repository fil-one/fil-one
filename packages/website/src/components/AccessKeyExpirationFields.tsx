import { Input, type InputSize } from './Input.js';
import { RadioOption } from './RadioOption.js';

export type ExpirationOption = 'never' | '30d' | 'custom';

type AccessKeyExpirationFieldsProps = {
  value: ExpirationOption;
  customDate: string | null;
  onChange: (value: ExpirationOption) => void;
  onDateChange: (date: string | null) => void;
  /** Height of the custom date field, matching the other fields in the form. */
  size?: InputSize;
  /** Lets the form send focus to the date field when it was left empty. */
  dateId?: string;
  dateInvalid?: boolean;
};

const OPTIONS: { value: ExpirationOption; label: string }[] = [
  { value: 'never', label: 'Never expires' },
  { value: '30d', label: '30 days' },
  { value: 'custom', label: 'Custom' },
];

export function AccessKeyExpirationFields({
  value,
  customDate,
  onChange,
  onDateChange,
  size = 'md',
  dateId,
  dateInvalid,
}: AccessKeyExpirationFieldsProps) {
  function handleOptionChange(option: ExpirationOption) {
    onChange(option);
    if (option !== 'custom') {
      onDateChange(null);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {OPTIONS.map((option) => (
          <RadioOption
            key={option.value}
            name="expiration"
            value={option.value}
            checked={value === option.value}
            onChange={() => handleOptionChange(option.value)}
          >
            {option.label}
          </RadioOption>
        ))}
      </div>

      {value === 'custom' && (
        <Input
          id={dateId}
          type="date"
          aria-label="Custom expiration date"
          value={customDate ?? ''}
          min={new Date().toISOString().split('T')[0]}
          onChange={(date) => onDateChange(date || null)}
          inputSize={size}
          invalid={dateInvalid}
        />
      )}
    </div>
  );
}
