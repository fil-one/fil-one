import { useState } from 'react';
import { ArrowRightIcon, XIcon } from '@phosphor-icons/react/dist/ssr';
import clsx from 'clsx';

import { Button } from './Button';

export type BannerVariant = 'error' | 'warning' | 'info';

export type BannerProps = {
  variant?: BannerVariant;
  children: React.ReactNode;
  action?: {
    label: string;
    href?: string;
    onClick?: () => void;
  };
  onClose?: () => void;
};

const containerStyles: Record<BannerVariant, string> = {
  error: 'border-error-border bg-error-surface',
  warning: 'border-warning-border bg-warning-surface',
  info: 'border-info-border bg-info-surface',
};

const textStyles: Record<BannerVariant, string> = {
  error: 'text-error-foreground',
  warning: 'text-warning-foreground',
  info: 'text-info-foreground',
};

export function Banner({ variant = 'info', children, action, onClose }: BannerProps) {
  const [dismissed, setDismissed] = useState(false);

  if (variant !== 'error' && dismissed) return null;

  function handleClose() {
    setDismissed(true);
    onClose?.();
  }

  return (
    <div
      className={clsx(
        'relative flex w-full shrink-0 items-center justify-center gap-3 border-b py-2 pr-10 pl-6',
        containerStyles[variant],
      )}
      role="alert"
    >
      <p className={clsx('text-xs font-medium', textStyles[variant])}>{children}</p>
      {action && (
        <Button
          variant={variant === 'error' ? 'destructive' : 'tertiary'}
          size="sm"
          href={action.href}
          onClick={action.onClick}
          icon={variant !== 'error' ? ArrowRightIcon : undefined}
          iconPosition="right"
          className={
            variant === 'warning'
              ? 'text-warning-foreground hover:text-warning-foreground hover:bg-warning-surface-strong [&_.button-custom-icon]:text-warning-foreground'
              : undefined
          }
        >
          {action.label}
        </Button>
      )}
      {variant !== 'error' && (
        <button
          type="button"
          onClick={handleClose}
          aria-label="Dismiss"
          className={clsx(
            // A padded target with a fill on hover, rather than a bare 14px glyph.
            'absolute right-3 rounded-md p-1 transition-colors duration-150 focus-visible:brand-outline',
            variant === 'warning'
              ? 'text-warning-accent hover:bg-warning-surface-strong hover:text-warning-foreground'
              : 'text-zinc-400 hover:bg-zinc-950/5 hover:text-zinc-600',
          )}
        >
          <XIcon width={14} height={14} />
        </button>
      )}
    </div>
  );
}
