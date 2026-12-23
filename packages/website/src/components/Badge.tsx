import clsx from 'clsx';

import { Tooltip } from './Tooltip';

export type BadgeColor = 'green' | 'blue' | 'red' | 'grey' | 'amber';
export type BadgeSize = 'xs' | 'sm' | 'md' | 'lg';
export type BadgeWeight = 'regular' | 'medium';
export type BadgeStrength = 'subtle' | 'strong';
export type BadgeVariant = 'default' | 'solid';

type BadgeProps = {
  children: React.ReactNode;
  color?: BadgeColor;
  size?: BadgeSize;
  weight?: BadgeWeight;
  strength?: BadgeStrength;
  variant?: BadgeVariant;
  dot?: boolean;
  description?: React.ReactNode;
  className?: string;
  /** Stable identifiers for tests — forwarded to the root span. */
  id?: string;
  'data-testid'?: string;
  'data-status'?: string;
};

const colorStyles: Record<BadgeStrength, Record<BadgeColor, string>> = {
  subtle: {
    green: 'bg-success-surface text-success-foreground',
    blue: 'bg-info-surface text-info-foreground',
    red: 'bg-error-surface text-error-foreground',
    grey: 'bg-surface-muted text-zinc-700',
    amber: 'bg-warning-surface text-warning-foreground',
  },
  strong: {
    green: 'bg-success-surface-strong text-success-foreground',
    blue: 'bg-info-surface-strong text-info-foreground',
    red: 'bg-error-surface-strong text-error-foreground',
    grey: 'bg-surface-strong text-zinc-800',
    amber: 'bg-warning-surface-strong text-warning-foreground',
  },
};

const solidColorStyles: Record<BadgeColor, string> = {
  green: 'bg-success-solid text-white',
  blue: 'bg-info-solid text-white',
  red: 'bg-error-solid text-white',
  amber: 'bg-warning-solid text-white',
  grey: 'bg-zinc-600 text-white',
};

const dotStyles: Record<BadgeColor, string> = {
  green: 'bg-success-dot',
  blue: 'bg-info-dot',
  red: 'bg-error-dot',
  amber: 'bg-warning-dot',
  grey: 'bg-zinc-400',
};

const solidDotStyles: Record<BadgeColor, string> = {
  green: 'bg-white/60',
  blue: 'bg-white/60',
  red: 'bg-white/60',
  amber: 'bg-white/60',
  grey: 'bg-white/60',
};

// `xs` matches the 11px helper text it sits beside, for a status note on a settings row.
const sizeStyles: Record<BadgeSize, string> = {
  xs: 'text-meta py-0.5 gap-1',
  sm: 'text-xs py-0.5 gap-1',
  md: 'text-sm py-0.5 gap-1.5',
  lg: 'text-sm py-1 gap-1.5',
};

const paddingXStyles: Record<BadgeSize, { dot: string; noDot: string }> = {
  xs: { dot: 'px-1.5', noDot: 'px-1.5' },
  sm: { dot: 'px-1.5', noDot: 'px-2' },
  md: { dot: 'px-2', noDot: 'px-2.5' },
  lg: { dot: 'px-2.5', noDot: 'px-3' },
};

const dotSizeStyles: Record<BadgeSize, string> = {
  xs: 'size-1.5',
  sm: 'size-1.5',
  md: 'size-2',
  lg: 'size-2',
};

const weightStyles: Record<BadgeWeight, string> = {
  regular: 'font-normal',
  medium: 'font-medium',
};

export function Badge({
  children,
  color = 'grey',
  size = 'md',
  weight = 'medium',
  strength = 'subtle',
  variant = 'default',
  dot,
  description,
  className,
  ...rest
}: BadgeProps) {
  const isSolid = variant === 'solid';

  const badge = (
    <span
      {...rest}
      className={clsx(
        'inline-flex items-center rounded-full',
        isSolid ? solidColorStyles[color] : colorStyles[strength][color],
        sizeStyles[size],
        dot ? paddingXStyles[size].dot : paddingXStyles[size].noDot,
        weightStyles[weight],
        className,
      )}
    >
      {dot && (
        <span
          className={clsx(
            'rounded-full shrink-0',
            isSolid ? solidDotStyles[color] : dotStyles[color],
            dotSizeStyles[size],
          )}
        />
      )}
      {children}
    </span>
  );

  if (description !== undefined) {
    return (
      <Tooltip content={description} side="bottom">
        {badge}
      </Tooltip>
    );
  }

  return badge;
}
