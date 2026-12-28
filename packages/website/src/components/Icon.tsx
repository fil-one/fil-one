import type { ComponentType, SVGProps } from 'react';

import type { Icon as PhosphorIcon, IconWeight } from '@phosphor-icons/react';

export type IconProps = {
  component: PhosphorIcon | ComponentType<SVGProps<SVGSVGElement>>;
  color?: keyof typeof colorStyles;
  size?: number;
  weight?: IconWeight;
};

const colorStyles = {
  inherit: 'inherit',
  success: 'text-success-accent',
  error: 'text-error-accent',
};

export function Icon({
  component: Component,
  color = 'inherit',
  size = 24,
  weight = 'regular',
}: IconProps) {
  return (
    <span aria-hidden="true" className={colorStyles[color]}>
      <Component weight={weight} width={size} height={size} />
    </span>
  );
}
