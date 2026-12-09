import { describe, expect, it } from 'vitest';
import { issueLinks, parseInline, parseMarkdown } from './markdown';

describe('parseInline', () => {
  it('reads code, bold, italic and links, and leaves everything else as text', () => {
    expect(parseInline('Run `pnpm test` and **do not** skip *any*, see [the docs](https://example.com/a).')).toEqual([
      'Run ',
      { t: 'code', text: 'pnpm test' },
      ' and ',
      { t: 'bold', children: ['do not'] },
      ' skip ',
      { t: 'italic', children: ['any'] },
      ', see ',
      { t: 'link', href: 'https://example.com/a', children: ['the docs'] },
      '.',
    ]);
    // arithmetic, snake_case and markup inside code are not formatting
    expect(parseInline('2 * 3 * 4 and snake_case_name and `**kept**`')).toEqual(['2 * 3 * 4 and snake_case_name and ', { t: 'code', text: '**kept**' }]);
    // only http(s) addresses become links: nothing a page could run
    expect(parseInline('[x](javascript:alert(1)) <b>bold</b>')).toEqual(['[x](javascript:alert(1)) <b>bold</b>']);
  });

  it('links a bare address without the punctuation after it, and #123 only where the repository is known', () => {
    expect(parseInline('See https://github.com/acme/app/pull/7.')).toEqual(['See ', { t: 'link', href: 'https://github.com/acme/app/pull/7', children: ['https://github.com/acme/app/pull/7'] }, '.']);
    expect(parseInline('Fixes #3352', issueLinks('acme/app'))).toEqual(['Fixes ', { t: 'link', href: 'https://github.com/acme/app/issues/3352', children: ['#3352'] }]);
    expect(parseInline('Fixes #3352')).toEqual(['Fixes #3352']);
    expect(issueLinks(undefined)).toBeUndefined();
  });
});

describe('parseMarkdown', () => {
  it('reads the blocks an agent writes', () => {
    const blocks = parseMarkdown(['# Plan', '', 'Two steps:', '1. Read it', '   - with care', '2. Fix it', '', '```ts', 'const a = `x`;', '```', '', '> quoted', '', '| File | Lines |', '| --- | --- |', '| a.ts | 12 |', '', '---', 'Done.'].join('\r\n'));
    expect(blocks.map((b) => b.t)).toEqual(['h', 'p', 'list', 'code', 'quote', 'table', 'hr', 'p']);
    expect(blocks[2]).toEqual({ t: 'list', items: [{ depth: 0, marker: '1.', inline: ['Read it'] }, { depth: 1, marker: '-', inline: ['with care'] }, { depth: 0, marker: '2.', inline: ['Fix it'] }] });
    expect(blocks[3]).toEqual({ t: 'code', lang: 'ts', text: 'const a = `x`;' });
    expect(blocks[5]).toEqual({ t: 'table', head: [['File'], ['Lines']], rows: [[['a.ts'], ['12']]] });
  });

  it('keeps plain text as one paragraph per blank line, and a fence nobody closed to the end', () => {
    expect(parseMarkdown('(a) First\n(b) Second\n\nBoth are small.')).toEqual([{ t: 'p', inline: ['(a) First\n(b) Second'] }, { t: 'p', inline: ['Both are small.'] }]);
    expect(parseMarkdown('```\nleft open')).toEqual([{ t: 'code', lang: '', text: 'left open' }]);
    expect(parseMarkdown('')).toEqual([]);
  });
});
