import type { ComponentType, SVGProps } from 'react';

import type { Icon as PhosphorIcon } from '@phosphor-icons/react';
import clsx from 'clsx';

export type IconBoxColor = 'blue' | 'green' | 'red' | 'grey' | 'amber';
export type IconBoxSize = 'sm' | 'md' | 'lg';
export type IconBoxRounded = 'lg' | 'xl' | 'full';

type IconBoxProps = {
  icon: PhosphorIcon | ComponentType<SVGProps<SVGSVGElement>>;
  color?: IconBoxColor;
  size?: IconBoxSize;
  rounded?: IconBoxRounded;
  className?: string;
};

const colorStyles: Record<IconBoxColor, string> = {
  blue: 'bg-info-surface-strong text-info-accent',
  green: 'bg-success-surface-strong text-success-accent',
  red: 'bg-error-surface-strong text-error-accent',
  grey: 'bg-surface-strong text-zinc-600',
  amber: 'bg-warning-surface-strong text-warning-accent',
};

const sizeStyles: Record<IconBoxSize, { container: string; iconSize: number }> = {
  sm: { container: 'p-1.5', iconSize: 14 },
  md: { container: 'p-2.5', iconSize: 18 },
  lg: { container: 'p-4', iconSize: 22 },
};

const roundedStyles: Record<IconBoxRounded, string> = {
  lg: 'rounded-lg',
  xl: 'rounded-xl',
  full: 'rounded-full',
};

export function IconBox({
  icon: Icon,
  color = 'blue',
  size = 'md',
  rounded,
  className,
}: IconBoxProps) {
  const defaultRounded: IconBoxRounded = size === 'lg' ? 'xl' : 'lg';
  const resolvedRounded = rounded ?? defaultRounded;
  const { container, iconSize } = sizeStyles[size];
  return (
    <div
      aria-hidden="true"
      className={clsx(
        'inline-flex items-center justify-center shrink-0',
        colorStyles[color],
        container,
        roundedStyles[resolvedRounded],
        className,
      )}
    >
      <Icon width={iconSize} height={iconSize} />
    </div>
  );
}
