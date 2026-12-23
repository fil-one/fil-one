import { clsx } from 'clsx';

export type CardPadding = 'none' | 'md';
export type CardColor = 'white' | 'subtle';

type CardProps = {
  children: React.ReactNode;
  shadow?: boolean;
  padding?: CardPadding;
  color?: CardColor;
  className?: string;
} & React.HTMLAttributes<HTMLDivElement>;

const paddingStyles: Record<CardPadding, string> = {
  none: '',
  md: 'p-5',
};

const colorStyles: Record<CardColor, string> = {
  white: 'bg-surface',
  subtle: 'bg-surface-subtle',
};

/**
 * The surface every panel on a page sits on: border, radius, fill and padding.
 * For a panel with nothing to show, put an unbordered `EmptyStateCard` inside.
 */
export function Card({
  children,
  shadow = true,
  padding = 'md',
  color = 'white',
  className,
  ...rest
}: CardProps) {
  return (
    <div
      className={clsx(
        'rounded-xl border border-line',
        colorStyles[color],
        paddingStyles[padding],
        shadow && 'shadow-xs',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}
