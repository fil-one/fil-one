import validator from 'validator';
import { EMAIL_COLORS, renderButton, renderLink, renderParagraph } from './email-layout.ts';

/**
 * An email's content as blocks, so its text and HTML versions come from one
 * description and say the same thing. `renderEmailLayout` (lib/email-layout.ts)
 * wraps the HTML in the Fil One card.
 *
 * Block text is plain: it is escaped here on its way into the HTML.
 */

/** A run of text, some of it linked. */
export type InlineContent = string | { text: string; url: string };

export type EmailBlock =
  | { kind: 'paragraph'; content: InlineContent[] }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'table'; header: string[]; rows: string[][] };

export function buildParagraph(...content: InlineContent[]): EmailBlock {
  return { kind: 'paragraph', content };
}

export function buildButtonBlock(label: string, url: string): EmailBlock {
  return { kind: 'button', label, url };
}

export function buildInlineLink(text: string, url: string): InlineContent {
  return { text, url };
}

/** The text version: a link's address follows its words, since text cannot hide it. */
export function renderBlocksText(blocks: EmailBlock[]): string {
  return blocks.map(renderBlockText).join('\n\n');
}

/** The HTML version, for `renderEmailLayout`'s `contentHtml`. */
export function renderBlocksHtml(blocks: EmailBlock[]): string {
  return blocks.map(renderBlockHtml).join('\n');
}

function renderBlockText(block: EmailBlock): string {
  switch (block.kind) {
    case 'paragraph':
      return block.content.map(renderInlineText).join('');
    case 'button':
      return `${block.label}: ${block.url}`;
    case 'table':
      return [block.header, ...block.rows].map((cells) => cells.join('  ')).join('\n');
  }
}

function renderInlineText(part: InlineContent): string {
  if (typeof part === 'string') return part;
  // An address linked to itself would otherwise appear twice
  if (part.url === `mailto:${part.text}`) return part.text;
  return `${part.text} (${part.url.replace(/^mailto:/, '')})`;
}

function renderBlockHtml(block: EmailBlock): string {
  switch (block.kind) {
    case 'paragraph':
      return renderParagraph(
        block.content
          .map((part) =>
            typeof part === 'string' ? validator.escape(part) : renderLink(part.text, part.url),
          )
          .join(''),
      );
    case 'button':
      return renderButton(block.label, block.url);
    case 'table':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px;border-collapse:collapse;">
${[renderRow(block.header, true), ...block.rows.map((cells) => renderRow(cells, false))].join('\n')}
</table>`;
  }
}

function renderRow(cells: string[], isHeader: boolean): string {
  return `<tr>${cells.map((text) => renderCell(text, isHeader)).join('')}</tr>`;
}

function renderCell(text: string, isHeader: boolean): string {
  const emphasis = isHeader
    ? `color:${EMAIL_COLORS.zinc900};font-weight:500;`
    : `color:${EMAIL_COLORS.zinc600};`;
  return `<td style="padding:8px 6px;border-top:1px solid ${EMAIL_COLORS.zinc200};font-size:13px;line-height:18px;vertical-align:top;${emphasis}">${validator.escape(text)}</td>`;
}
