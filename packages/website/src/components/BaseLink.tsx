import type { AnchorHTMLAttributes } from 'react';

import { Link } from '@tanstack/react-router';

export type BaseLinkProps = {
  href: string;
  children?: React.ReactNode;
  className?: string;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>;

function isInternalLink(href: string): boolean {
  return href.startsWith('/') || href.startsWith('#');
}

/**
 * A link with no look of its own. It picks the router, a new tab or the mail
 * app from the address. Use it only to build a component that styles itself,
 * such as `Button` or a sidebar row. Anything a page renders as a link in text
 * is a `Link`.
 */
export function BaseLink({ href, children, ...rest }: BaseLinkProps) {
  if (href.startsWith('mailto:')) {
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  }

  if (isInternalLink(href)) {
    return (
      <Link to={href} {...rest}>
        {children}
      </Link>
    );
  }

  return (
    <a rel="noopener noreferrer" href={href} target="_blank" {...rest}>
      {children}
    </a>
  );
}
