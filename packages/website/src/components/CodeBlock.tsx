import { CopySimpleIcon, CheckIcon } from '@phosphor-icons/react/dist/ssr';
import { clsx } from 'clsx';
import { Fragment } from 'react';
import { useCopyToClipboard } from '../lib/use-copy-to-clipboard.js';

export type CodeBlockProps = {
  code: string;
  language?: string;
  className?: string;
  /**
   * Lighter presentation for inline/stepped contexts: drops the border and
   * language header, and reveals the copy control on hover or focus where the
   * pointer can hover (always shown on touch). Use inside a card that already
   * supplies the surrounding chrome.
   */
  minimal?: boolean;
  /**
   * Wraps long lines instead of scrolling them sideways, for prose such as
   * instructions to paste, or a value in a narrow column that cannot be checked
   * before pasting once it is cut off at the edge. Other code keeps scrolling,
   * since a wrapped command reads as two. Copying gives the text as written
   * either way.
   */
  wrap?: boolean;
};

/**
 * Where wrapped code may break, beyond the spaces: after a slash or a comma, so
 * a URL, path or JSON value breaks between its parts rather than mid-word. A
 * `//` stays whole. <wbr> adds no text, so a copied selection is unchanged.
 */
const BREAK_AFTER = /(?<=[/,])(?!\/)/;

function getBreakableWord(word: string) {
  return word.split(BREAK_AFTER).map((part, index) => (
    <Fragment key={index}>
      {index > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

/**
 * The code laid out for wrapping. A flag such as `--transport` is kept on one
 * line: browsers would otherwise break after its dashes and leave them alone at
 * the end of a line.
 */
function getWrappableCode(code: string) {
  return code.split(/(\s+)/).map((word, index) =>
    word.startsWith('-') ? (
      <span key={index} className="whitespace-nowrap">
        {word}
      </span>
    ) : (
      <Fragment key={index}>{getBreakableWord(word)}</Fragment>
    ),
  );
}

export function CodeBlock({ code, language, className, minimal, wrap }: CodeBlockProps) {
  const { copied, copy } = useCopyToClipboard();
  const shown = wrap ? getWrappableCode(code) : code;

  const CopyIcon = copied ? CheckIcon : CopySimpleIcon;
  const overflow = wrap ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto';

  if (minimal) {
    return (
      <div
        className={clsx(
          'group relative rounded-lg bg-zinc-50 py-2.5 pr-10 pl-3 font-mono text-meta leading-5 text-zinc-800',
          className,
        )}
      >
        <button
          type="button"
          onClick={() => void copy(code)}
          aria-label={copied ? 'Copied!' : 'Copy code'}
          // Hidden until hover only where the pointer can hover: on touch,
          // tablets included, there is no hover to reveal it, so it stays shown.
          className="absolute top-1.5 right-1.5 rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-200 hover:text-zinc-700 focus-visible:brand-outline pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:focus-visible:opacity-100"
        >
          <CopyIcon width={14} height={14} />
        </button>
        <pre className={overflow}>
          <code>{shown}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className={clsx(
        'relative rounded-lg border border-zinc-200 bg-zinc-100/60 p-4 font-mono text-meta leading-5 text-zinc-800',
        className,
      )}
    >
      {/* Top bar: language label + copy button */}
      <div className="mb-3 flex items-center justify-between">
        {language ? <span className="text-xs text-zinc-600">{language}</span> : <span />}
        <button
          type="button"
          onClick={() => void copy(code)}
          aria-label={copied ? 'Copied!' : 'Copy code'}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-zinc-500 transition-colors hover:bg-zinc-200 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:ring-offset-1"
        >
          <CopyIcon width={14} height={14} />
          <span>{copied ? 'Copied!' : 'Copy'}</span>
        </button>
      </div>

      {/* Code content */}
      <pre className={clsx(overflow, 'rounded-md focus-visible:brand-outline')} tabIndex={0}>
        <code>{shown}</code>
      </pre>
    </div>
  );
}
