import { cn } from '../lib/utils.js';
import { Heading } from './Heading/Heading.js';

type PageLayoutProps = {
  title: React.ReactNode;
  /**
   * A small label above the title, for a page whose title is a name rather
   * than the page's own: the dashboard titles itself with the org's name, so
   * the reader still sees which page they are on.
   */
  eyebrow?: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  maxWidth?: string;
  className?: string;
  /** Optional id applied to the page heading (used as an e2e selector). */
  headingId?: string;
  /**
   * Makes the heading a focus target, for a page that has to put focus
   * somewhere when the control holding it disappears.
   */
  headingRef?: React.Ref<HTMLHeadingElement>;
};

export function PageLayout({
  title,
  eyebrow,
  description,
  action,
  children,
  maxWidth,
  className,
  headingId,
  headingRef,
}: PageLayoutProps) {
  return (
    <div
      className={cn(
        'px-5 pt-6 sm:px-8 lg:px-10 lg:pt-10',
        maxWidth && 'mx-auto',
        maxWidth,
        className,
      )}
    >
      <div className="mb-6 flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          {eyebrow && <p className="text-meta font-medium text-zinc-500">{eyebrow}</p>}
          <Heading
            ref={headingRef}
            id={headingId}
            tag="h1"
            size="xl"
            description={description}
            className={cn('wrap-anywhere', headingRef && 'outline-none')}
            {...(headingRef ? { tabIndex: -1 } : {})}
          >
            {title}
          </Heading>
        </div>
        {/* `action` is usually a <RequirePermission> element, which is truthy
            whether or not it renders anything — so the guard above it only ever
            asked "was a slot passed", and a denied role got an empty div holding
            the flex gap open. `empty:hidden` answers the question that matters:
            did anything come out. */}
        {action && <div className="shrink-0 empty:hidden">{action}</div>}
      </div>
      {children}
    </div>
  );
}
