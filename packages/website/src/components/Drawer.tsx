import { createContext, Fragment, useContext, useRef, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Transition,
  TransitionChild,
} from '@headlessui/react';
import { QuestionIcon, XIcon } from '@phosphor-icons/react/dist/ssr';

import { cn } from '../lib/utils';
import { IconButton } from './IconButton';
import { Tooltip } from './Tooltip';

/**
 * What the parts of one drawer share: how to close it with its slide-out, and
 * the test id the parts derive theirs from.
 */
type DrawerContextValue = { close: () => void; testId: string };

const DrawerContext = createContext<DrawerContextValue | null>(null);

function useDrawer(): DrawerContextValue {
  const context = useContext(DrawerContext);
  if (!context) throw new Error('Drawer parts must be rendered inside a Drawer');
  return context;
}

/** Closes the drawer the caller sits in, playing its slide-out first. */
export function useCloseDrawer(): () => void {
  return useDrawer().close;
}

const WIDTHS = {
  /** Facts and lists: the access key and bucket details. */
  md: 'sm:w-100',
  /** Wide enough for an image preview to read: the object details. */
  lg: 'sm:w-120',
} as const;

export type DrawerProps = {
  /** Called once the slide-out has finished, so the caller can unmount it. */
  onClose: () => void;
  /** The drawer's own id; its parts add `-panel`, `-close` and `-actions`. */
  testId: string;
  width?: keyof typeof WIDTHS;
  /**
   * Starts focus on the panel rather than its first control. For a drawer whose
   * first control shows a tooltip on focus, which would otherwise pop up on
   * every open.
   */
  focusPanel?: boolean;
  onKeyDown?: (event: React.KeyboardEvent, panel: HTMLDivElement | null) => void;
  /** `DrawerHeader`, `DrawerBody` and optionally `DrawerFooter`, in that order. */
  children: React.ReactNode;
};

/**
 * A panel that slides in from the right over the page, for reading about one
 * thing without leaving the list it came from.
 *
 * Built on Headless UI's `Dialog`, as `Modal` is, for what a modal panel owes a
 * keyboard: focus moves in when it opens, Tab stays inside, Escape and the
 * backdrop close it, and focus goes back to whatever opened it. It mounts open:
 * closing plays the slide-out, then `onClose` tells the caller to unmount it.
 * Full width on a phone.
 */
export function Drawer({
  onClose,
  testId,
  width = 'md',
  focusPanel = false,
  onKeyDown,
  children,
}: DrawerProps) {
  const [open, setOpen] = useState(true);
  const panelRef = useRef<HTMLDivElement>(null);
  const context: DrawerContextValue = { close: () => setOpen(false), testId };

  return (
    <Transition show={open} appear as={Fragment} afterLeave={onClose}>
      <Dialog
        data-testid={testId}
        className="relative z-40"
        initialFocus={focusPanel ? panelRef : undefined}
        onClose={context.close}
        onKeyDown={onKeyDown && ((event) => onKeyDown(event, panelRef.current))}
      >
        <TransitionChild
          as={Fragment}
          enter="transition-opacity duration-200 ease-out"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="transition-opacity duration-200 ease-in"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <DialogBackdrop data-testid={`${testId}-overlay`} className="fixed inset-0 bg-black/40" />
        </TransitionChild>
        <div className={cn('fixed inset-y-0 right-0 flex w-full', WIDTHS[width])}>
          {/* No resting transform: the classes that slide the panel apply only
              while it moves, so nothing inside is positioned against a
              transformed ancestor once it is open. */}
          <TransitionChild
            as={Fragment}
            enter="transition-transform duration-200 ease-out"
            enterFrom="translate-x-full"
            leave="transition-transform duration-200 ease-in"
            leaveTo="translate-x-full"
          >
            <DialogPanel
              ref={panelRef}
              tabIndex={focusPanel ? -1 : undefined}
              data-testid={`${testId}-panel`}
              className="flex w-full flex-col bg-white shadow-xl outline-none"
            >
              <DrawerContext.Provider value={context}>{children}</DrawerContext.Provider>
            </DialogPanel>
          </TransitionChild>
        </div>
      </Dialog>
    </Transition>
  );
}

/**
 * The drawer's title, a quieter line under it, and the close button, with any
 * other header buttons (stepping, expanding) before it.
 */
export function DrawerHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const { close, testId } = useDrawer();
  return (
    <div className="flex flex-shrink-0 items-start justify-between gap-3 border-b border-zinc-100 px-5 py-4">
      {/* min-w-0 so a long name wraps inside the header rather than pushing the
          buttons off the panel. Two lines at most, with the whole name on hover. */}
      <div className="flex min-w-0 flex-col gap-1">
        <DialogTitle
          className="line-clamp-2 text-base font-medium wrap-anywhere text-zinc-900"
          title={title}
        >
          {title}
        </DialogTitle>
        {subtitle && (
          <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-500">{subtitle}</div>
        )}
      </div>
      {/* The 30px buttons centre on the title's 24px first line, 3px over it
          each side, so they set neither the header's height nor its top edge */}
      <div className="-my-0.75 flex shrink-0 items-center gap-1">
        {actions}
        <IconButton
          icon={XIcon}
          data-testid={`${testId}-close`}
          aria-label="Close"
          className="focus-visible:brand-outline"
          onClick={close}
        />
      </div>
    </div>
  );
}

/**
 * The scrolling middle of the drawer. `bands` splits its sections with
 * full-width hairlines, for a drawer of facts; without it they are spaced
 * apart, for a drawer led by a preview.
 */
export function DrawerBody({
  bands = false,
  children,
}: {
  bands?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex-1 overflow-y-auto">
      <div
        className={cn(
          'flex flex-col text-ui',
          bands ? 'divide-y divide-zinc-100 *:px-5 *:py-5' : 'gap-5 px-5 py-5',
        )}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * The drawer's actions, pinned under the scrolling body so they stay in reach
 * however far down the user is, and within thumb reach on a phone.
 *
 * Laid out the same in every drawer: icon-only actions at the start, Delete
 * first and grey until hovered, so it is never next to the button being reached
 * for; labelled actions at the end, the main one last.
 */
export function DrawerFooter({ start, end }: { start?: React.ReactNode; end?: React.ReactNode }) {
  const { testId } = useDrawer();
  return (
    <div
      data-testid={`${testId}-actions`}
      className="flex flex-shrink-0 items-center gap-2 border-t border-zinc-100 px-5 py-3"
    >
      {start}
      <div className="ml-auto flex items-center gap-2">{end}</div>
    </div>
  );
}

/** A titled group within `DrawerBody`. */
export function DrawerSection({
  title,
  testId,
  children,
}: {
  title: React.ReactNode;
  /** Appended to the drawer's own id, as `<drawer>-section-<testId>`. */
  testId: string;
  children: React.ReactNode;
}) {
  const drawer = useDrawer();
  return (
    <section data-testid={`${drawer.testId}-section-${testId}`}>
      <h3 className="text-xs font-medium text-zinc-500">{title}</h3>
      {/* More room than the 12px between rows, so the heading reads as
          introducing the group rather than as its first row */}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** Label and value pairs, the labels in one column sized to the longest. */
export function DrawerFacts({ testId, children }: { testId?: string; children: React.ReactNode }) {
  return (
    <dl
      data-testid={testId}
      className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-3"
    >
      {children}
    </dl>
  );
}

/**
 * One label and its value in `DrawerFacts`, with an optional `help` tooltip
 * beside the label saying what it means.
 */
export function DrawerFact({
  label,
  help,
  children,
}: {
  label: string;
  help?: string;
  children: React.ReactNode;
}) {
  return (
    <>
      {/* A shared minimum width, so values line up from one group of facts
          to the next even though each grid sizes its own label column */}
      <dt className="flex min-w-24 items-center gap-1 text-zinc-500">
        {label}
        {help && (
          // Focusable, since the explanation appears nowhere else on the page.
          // With no `label`, a screen reader announces the explanation itself.
          <Tooltip content={help} side="bottom" focusable>
            <QuestionIcon size={14} className="text-zinc-500 hover:text-zinc-700" aria-hidden />
          </Tooltip>
        )}
      </dt>
      <dd className="min-w-0 text-zinc-900">{children}</dd>
    </>
  );
}
