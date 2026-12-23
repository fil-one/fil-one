import { describe, expect, it } from 'vitest';
import {
  buildButtonBlock,
  buildInlineLink,
  buildParagraph,
  type EmailBlock,
  renderBlocksHtml,
  renderBlocksText,
} from './email-blocks.ts';

describe('renderBlocksText', () => {
  it.each<{ case: string; block: EmailBlock; expected: string }>([
    {
      case: 'a link as its words and then its address',
      block: buildParagraph('Read ', buildInlineLink('the docs', 'https://any.example/docs'), '.'),
      expected: 'Read the docs (https://any.example/docs).',
    },
    {
      case: 'an email address once',
      block: buildParagraph(buildInlineLink('any@example.com', 'mailto:any@example.com')),
      expected: 'any@example.com',
    },
    {
      case: 'an email link with other words as those words and then the address',
      block: buildParagraph(buildInlineLink('Email us', 'mailto:any@example.com')),
      expected: 'Email us (any@example.com)',
    },
    {
      case: 'a button as its label and address',
      block: buildButtonBlock('Open', 'https://any.example'),
      expected: 'Open: https://any.example',
    },
    {
      case: 'the header and every cell of a two-column table',
      block: { kind: 'table', header: ['A', 'B'], rows: [['a1', 'b1']] },
      expected: 'A  B\na1  b1',
    },
    {
      case: 'the header and every cell of a four-column table',
      block: { kind: 'table', header: ['A', 'B', 'C', 'D'], rows: [['a1', 'b1', 'c1', 'd1']] },
      expected: 'A  B  C  D\na1  b1  c1  d1',
    },
  ])('renders $case', ({ block, expected }) => {
    expect(renderBlocksText([block])).toBe(expected);
  });

  it('separates blocks with a blank line', () => {
    expect(renderBlocksText([buildParagraph('One'), buildParagraph('Two')])).toBe('One\n\nTwo');
  });
});

describe('renderBlocksHtml', () => {
  it.each<{ case: string; block: EmailBlock }>([
    { case: 'a paragraph', block: buildParagraph('Acme <b>') },
    { case: 'a link', block: buildParagraph(buildInlineLink('Acme <b>', 'https://any.example')) },
    { case: 'a button', block: buildButtonBlock('Acme <b>', 'https://any.example') },
    { case: 'a table header', block: { kind: 'table', header: ['Acme <b>'], rows: [] } },
    { case: 'a table cell', block: { kind: 'table', header: [], rows: [['Acme <b>']] } },
  ])('escapes the text of $case', ({ block }) => {
    const html = renderBlocksHtml([block]);

    expect(html).toContain('Acme &lt;b&gt;');
    expect(html).not.toContain('<b>');
  });
});
