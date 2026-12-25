import type { ComponentType, SVGProps } from 'react';

import { ArrowUpRightIcon } from '@phosphor-icons/react/dist/ssr';
import { clsx } from 'clsx';

import { BaseLink, type BaseLinkProps } from './BaseLink';

export type LinkVariant = 'subtle' | 'accent';

export type LinkProps = {
  variant?: LinkVariant;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
  /**
   * An icon before the text, in a quieter tone than the label, for a row of
   * links that each say what they lead to ("Invite your team", "Read the docs").
   * A link that has one gets a smaller external arrow, so the two icons do not
   * compete.
   */
  leadingIcon?: ComponentType<SVGProps<SVGSVGElement>>;
  className?: string;
} & BaseLinkProps;

const variantClasses: Record<LinkVariant, string> = {
  subtle: 'text-zinc-500 hover:text-zinc-900',
  accent: 'text-brand-600 hover:underline',
};

function isExternal(href: string): boolean {
  return !href.startsWith('/') && !href.startsWith('#') && !href.startsWith('mailto:');
}

/**
 * A text link, and the one pages use: colour, focus ring and an arrow when it
 * leaves the console. It is built on `BaseLink`, which has no styling.
 */
export function Link({
  variant = 'subtle',
  icon: Icon,
  leadingIcon: LeadingIcon,
  className,
  children,
  href,
  ...rest
}: LinkProps) {
  const TrailingIcon = Icon ?? (isExternal(href) ? ArrowUpRightIcon : null);
  const trailingSize = LeadingIcon ? 10 : 12;

  return (
    <BaseLink
      href={href}
      className={clsx(
        'inline-flex items-center rounded-md font-medium transition-colors duration-150 focus-visible:brand-outline',
        LeadingIcon ? 'group gap-1.5' : 'gap-1',
        variantClasses[variant],
        className,
      )}
      {...rest}
    >
      {LeadingIcon && (
        <LeadingIcon
          width={14}
          height={14}
          aria-hidden="true"
          className="text-zinc-400 transition-colors duration-150 group-hover:text-current"
        />
      )}
      {children}
      {TrailingIcon && (
        <TrailingIcon width={trailingSize} height={trailingSize} aria-hidden="true" />
      )}
    </BaseLink>
  );
}
