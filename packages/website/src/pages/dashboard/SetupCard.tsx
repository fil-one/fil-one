import { BookOpenIcon, CheckIcon, UserPlusIcon } from '@phosphor-icons/react/dist/ssr';
import { clsx } from 'clsx';

import { DOCS_URL } from '@filone/shared';

import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Link } from '../../components/Link';

export interface SetupProgress {
  hasBucket: boolean;
  hasKey: boolean;
  hasObject: boolean;
}

/** Setup is done once something is stored: the bucket and key steps lead there. */
export function isSetupComplete(progress: SetupProgress): boolean {
  return progress.hasObject;
}

/**
 * The first word of a person's name, for the greeting. Null when the identity
 * provider sent nothing usable: an email address in the name field reads as a
 * bug, not a welcome, so the greeting drops the name instead.
 */
export function getFirstName(name: string | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0];
  if (!first || first.includes('@')) return null;
  return first;
}

type Step = {
  id: string;
  title: string;
  description: string;
  done: boolean;
  action?: { label: string; href: string };
};

/**
 * Stands in for the usage chart and bucket list while an org has stored
 * nothing, since both would only show zeros. It is the one place the dashboard
 * greets by name: on a first visit the greeting is true, and it leaves with the
 * card once the first object lands.
 */
export function SetupCard({
  progress,
  name,
  mayCreateBuckets,
  mayCreateKeys,
  mayInvite,
}: {
  progress: SetupProgress;
  name?: string;
  mayCreateBuckets: boolean;
  mayCreateKeys: boolean;
  mayInvite: boolean;
}) {
  const firstName = getFirstName(name);
  const steps: Step[] = [
    {
      id: 'bucket',
      title: 'Create a bucket',
      description: 'Buckets hold your objects. Pick a region close to your users.',
      done: progress.hasBucket,
      action: mayCreateBuckets ? { label: 'Create bucket', href: '/buckets/create' } : undefined,
    },
    {
      id: 'key',
      title: 'Create an API key',
      description: 'Connect any S3 client, SDK or tool with a key and the endpoint.',
      done: progress.hasKey,
      action: mayCreateKeys ? { label: 'Create API key', href: '/api-keys/create' } : undefined,
    },
    {
      id: 'object',
      title: 'Upload your first object',
      description: 'Upload from the bucket page, or from your S3 client.',
      done: progress.hasObject,
      action: progress.hasBucket ? { label: 'Open buckets', href: '/buckets' } : undefined,
    },
  ];
  // The first step not yet done is the only one that carries a filled button.
  const nextStepId = steps.find((step) => !step.done)?.id;
  const doneCount = steps.filter((step) => step.done).length;

  return (
    <Card padding="none" data-testid="dashboard-setup">
      <div className="flex flex-col gap-1 border-b border-zinc-200 p-5">
        <h2 className="text-base font-medium text-zinc-900">
          <span>{firstName ? `Welcome, ${firstName}` : 'Welcome to Fil One'}</span>{' '}
          {/* Decoration: screen readers get the greeting without "waving hand". */}
          <span aria-hidden="true">👋</span>
        </h2>
        <p className="text-sm text-zinc-500">
          Three steps to your first upload. {doneCount} of {steps.length} done.
        </p>
      </div>
      <ol className="divide-y divide-zinc-200">
        {steps.map((step, index) => (
          <li
            key={step.id}
            data-testid={`setup-step-${step.id}`}
            data-done={step.done}
            className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex gap-3">
              <span
                className={clsx(
                  'flex size-6 shrink-0 items-center justify-center rounded-full text-meta font-medium',
                  step.done ? 'bg-brand-600 text-white' : 'border border-zinc-300 text-zinc-500',
                )}
                aria-hidden="true"
              >
                {step.done ? <CheckIcon size={12} weight="bold" /> : index + 1}
              </span>
              <div>
                <p
                  className={clsx(
                    'text-ui font-medium',
                    step.done ? 'text-zinc-500 line-through' : 'text-zinc-900',
                  )}
                >
                  {step.title}
                  {step.done && <span className="sr-only"> (done)</span>}
                </p>
                <p className="text-meta text-zinc-500">{step.description}</p>
              </div>
            </div>
            {!step.done && step.action && (
              <Button
                variant={step.id === nextStepId ? 'primary' : 'ghost'}
                size="sm"
                href={step.action.href}
                className="shrink-0 self-start sm:self-auto"
              >
                {step.action.label}
              </Button>
            )}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-x-6 gap-y-1 border-t border-zinc-200 px-5 py-3 text-ui">
        {/* Inviting is something to do here; the docs are a way out. So the
            action leads, with an icon, and the docs link follows. */}
        {mayInvite && (
          <Link href="/members?tab=invitations" leadingIcon={UserPlusIcon}>
            Invite your team
          </Link>
        )}
        <Link href={DOCS_URL} leadingIcon={BookOpenIcon}>
          Read the docs
        </Link>
      </div>
    </Card>
  );
}
