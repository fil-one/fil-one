/**
 * The one header style for the dashboard's panels: a sentence-case `h2`, an
 * optional count beside it, and a trailing action. The old page used three
 * different treatments (an uppercase span, an uppercase `h2`, a title-case
 * `Heading`), which is how panels that belong together stop looking it.
 */
export function SectionHeader({
  title,
  meta,
  action,
  id,
}: {
  title: string;
  meta?: React.ReactNode;
  action?: React.ReactNode;
  id?: string;
}) {
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-zinc-200 px-4 py-2.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <h2 id={id} className="text-ui font-medium text-zinc-900">
          {title}
        </h2>
        {meta && <span className="text-meta whitespace-nowrap text-zinc-500">{meta}</span>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-3 text-ui">{action}</div>}
    </div>
  );
}
