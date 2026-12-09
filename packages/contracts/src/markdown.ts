/* A small Markdown reader for what agents write in a chat: headings, lists, tables, code, quotes, and inline bold, italic,
 * code and links. It gives plain data that each client draws with its own elements, so nothing an agent wrote is ever
 * injected as markup. Anything it does not know stays text. */

export type Inline =
  | string
  | { t: 'code'; text: string }
  | { t: 'bold'; children: Inline[] }
  | { t: 'italic'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] };

export type Block =
  | { t: 'p'; inline: Inline[] }
  | { t: 'h'; level: number; inline: Inline[] }
  | { t: 'code'; lang: string; text: string }
  /** Items are flat: `depth` is the nesting level, `marker` the bullet or number as written. */
  | { t: 'list'; items: { depth: number; marker: string; inline: Inline[] }[] }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'quote'; inline: Inline[] }
  | { t: 'hr' };

// Code first, so nothing inside it reads as formatting. Italic needs a non-space after the star, so `2 * 3 * 4` stays as
// it is. Underscores are left alone: snake_case is far more common. The last alternative is an issue or pull request
// reference: `#2722`, not part of a word or a path.
const INLINE = /`([^`\n]+)`|\*\*(?=\S)([^\n]*?\S)\*\*|\*(?=[^\s*])([^*\n]*?[^\s*])\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`)\]]+)|(?<![\w/&#])#(\d{1,7})\b/g;

/** `issues`: where `#123` leads, as in `https://github.com/owner/name/issues/` (GitHub sends a pull request's number on to it). Without it such references stay text. */
export function parseInline(text: string, issues?: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m[7] != null && !issues) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] != null) out.push({ t: 'code', text: m[1] });
    else if (m[2] != null) out.push({ t: 'bold', children: parseInline(m[2], issues) });
    else if (m[3] != null) out.push({ t: 'italic', children: parseInline(m[3], issues) });
    else if (m[4] != null) out.push({ t: 'link', href: m[5]!, children: parseInline(m[4]) });
    else if (m[7] != null) out.push({ t: 'link', href: issues + m[7], children: [m[0]] });
    else {
      // a bare address: the punctuation of the sentence after it is not part of it
      const url = m[6]!.replace(/[.,;:!?]+$/, '');
      out.push({ t: 'link', href: url, children: [url] });
      if (url.length < m[6]!.length) out.push(m[6]!.slice(url.length));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line: string, inline: (text: string) => Inline[]) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => inline(cell.trim()));

export function parseMarkdown(text: string, issues?: string): Block[] {
  const inline = (part: string) => parseInline(part, issues);
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', inline: inline(para.join('\n')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      // a fence nobody closed (a message cut short) runs to the end
      for (i++; i < lines.length && !(lines[i]!.trim().startsWith(fence[1]!) && FENCE.test(lines[i]!)); i++) body.push(lines[i]!);
      blocks.push({ t: 'code', lang: fence[2]!, text: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ t: 'h', level: heading[1]!.length, inline: inline(heading[2]!) });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ t: 'hr' });
      continue;
    }
    if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '') && lines[i + 1]!.includes('|')) {
      flush();
      const head = cells(line, inline);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|') && lines[i]!.trim(); i++) rows.push(cells(lines[i]!, inline));
      i--;
      blocks.push({ t: 'table', head, rows });
      continue;
    }
    if (ITEM.test(line)) {
      flush();
      const items: { depth: number; marker: string; text: string }[] = [];
      for (; i < lines.length; i++) {
        const item = ITEM.exec(lines[i]!);
        if (item) items.push({ depth: Math.floor(item[1]!.replace(/\t/g, '  ').length / 2), marker: item[2]!, text: item[3]! });
        // an indented line continues the item above it
        else if (lines[i]!.trim() && /^\s/.test(lines[i]!)) items.at(-1)!.text += `\n${lines[i]!.trim()}`;
        else break;
      }
      i--;
      // depth counts from the least indented item, so a list that is itself indented starts at 0
      const base = Math.min(...items.map((item) => item.depth));
      blocks.push({ t: 'list', items: items.map((item) => ({ depth: item.depth - base, marker: item.marker, inline: inline(item.text) })) });
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) quote.push(lines[i]!.replace(/^\s*>\s?/, ''));
      i--;
      blocks.push({ t: 'quote', inline: inline(quote.join('\n')) });
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}

/** Where `#123` leads in a repository on GitHub (`owner/name`): what `parseMarkdown` takes as `issues`. */
export const issueLinks = (repo: string | null | undefined): string | undefined => (repo ? `https://github.com/${repo}/issues/` : undefined);
