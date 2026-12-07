import { ClockIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react/dist/ssr';
import { clsx } from 'clsx';

import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import type { AttentionItem, AttentionSeverity } from './attention.js';

const ICONS: Record<AttentionSeverity, typeof WarningIcon> = {
  critical: WarningCircleIcon,
  warning: WarningIcon,
  housekeeping: ClockIcon,
};

const ICON_COLORS: Record<AttentionSeverity, string> = {
  critical: 'text-red-600',
  warning: 'text-amber-600',
  housekeeping: 'text-zinc-400',
};

/**
 * What needs a person, at the top of the dashboard. Renders nothing at all when
 * the list is empty: a permanent "all good" line is noise people learn to skip,
 * and it would claim health the console cannot always vouch for.
 *
 * The first row leads at full weight; the rest are compact single lines, so a
 * billing problem reads first even when housekeeping sits under it. The icon
 * carries the severity in colour and shape, and the row says it in words, so
 * nothing depends on colour alone.
 */
export function AttentionList({ items }: { items: AttentionItem[] }) {
  if (items.length === 0) return null;

  return (
    <Card
      padding="none"
      className="divide-y divide-zinc-200"
      aria-label="Needs attention"
      role="region"
    >
      {items.map((item, index) => (
        <AttentionRow key={item.id} item={item} lead={index === 0} />
      ))}
    </Card>
  );
}

function AttentionRow({ item, lead }: { item: AttentionItem; lead: boolean }) {
  const Icon = ICONS[item.severity];
  return (
    <div
      data-testid={`attention-${item.id}`}
      data-severity={item.severity}
      className={clsx(
        'flex flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between',
        lead ? 'py-4' : 'py-2.5',
      )}
    >
      <div className="flex min-w-0 gap-3">
        <Icon
          size={lead ? 18 : 16}
          weight={item.severity === 'housekeeping' ? 'regular' : 'fill'}
          aria-hidden="true"
          className={clsx('mt-0.5 shrink-0', ICON_COLORS[item.severity])}
        />
        <div className="min-w-0">
          <p className={clsx('text-zinc-900', lead ? 'text-sm font-medium' : 'text-ui')}>
            {item.title}
          </p>
          {item.detail && (
            <p className={clsx('text-zinc-500', lead ? 'mt-0.5 text-ui' : 'text-meta')}>
              {item.detail}
            </p>
          )}
        </div>
      </div>
      {item.action && (
        <Button
          variant={lead && item.severity !== 'housekeeping' ? 'primary' : 'ghost'}
          size="sm"
          href={item.action.href}
          className="shrink-0 self-start sm:self-auto"
        >
          {item.action.label}
        </Button>
      )}
    </div>
  );
}
