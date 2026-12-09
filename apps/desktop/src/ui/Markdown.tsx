import { issueLinks, parseMarkdown, type Block, type Inline } from '@craftops/contracts';
import { memo, type ReactNode } from 'react';
import { openLink } from './layout';

/* What an agent wrote, drawn with the app's own elements. Only what the reader knows becomes an element; the rest stays text. */

const inline = (nodes: Inline[]): ReactNode =>
  nodes.map((node, i) =>
    typeof node === 'string' ? (
      node
    ) : node.t === 'code' ? (
      <code key={i} className="rounded bg-active px-1 py-0.5 font-mono text-[0.9em]">
        {node.text}
      </code>
    ) : node.t === 'bold' ? (
      <strong key={i} className="font-semibold">
        {inline(node.children)}
      </strong>
    ) : node.t === 'italic' ? (
      <em key={i}>{inline(node.children)}</em>
    ) : (
      // opened outside the app, by the same rule as every other link
      <a
        key={i}
        href={node.href}
        title={node.href}
        className="text-accent-text underline underline-offset-2 [overflow-wrap:anywhere]"
        onClick={(e) => {
          e.preventDefault();
          void openLink(node.href);
        }}
      >
        {inline(node.children)}
      </a>
    ),
  );

function block(b: Block, key: number): ReactNode {
  switch (b.t) {
    case 'p':
      return (
        <p key={key} className="whitespace-pre-wrap">
          {inline(b.inline)}
        </p>
      );
    case 'h':
      return (
        <div key={key} role="heading" aria-level={b.level} className="pt-1 font-semibold">
          {inline(b.inline)}
        </div>
      );
    case 'code':
      return (
        <pre key={key} className="max-h-90 overflow-auto rounded-md bg-raised px-3 py-2 font-mono text-sm whitespace-pre-wrap">
          {b.text}
        </pre>
      );
    case 'list':
      return (
        <ul key={key} className="flex flex-col gap-1">
          {b.items.map((item, i) => (
            <li key={i} className="flex gap-2" style={{ paddingLeft: item.depth * 18 }}>
              <span aria-hidden className="w-5 shrink-0 text-right text-muted tabular-nums">
                {/\d/.test(item.marker) ? item.marker : '•'}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap">{inline(item.inline)}</span>
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <div key={key} className="overflow-x-auto rounded-md border border-line">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                {b.head.map((cell, i) => (
                  <th key={i} className="border-b border-line px-2.5 py-1.5 font-semibold">
                    {inline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, i) => (
                <tr key={i} className="border-b border-line last:border-b-0">
                  {row.map((cell, j) => (
                    <td key={j} className="px-2.5 py-1.5 align-top">
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'quote':
      return (
        <blockquote key={key} className="border-l-2 border-line-strong pl-3 whitespace-pre-wrap text-muted">
          {inline(b.inline)}
        </blockquote>
      );
    case 'hr':
      return <hr key={key} className="border-line" />;
  }
}

/** Memoized: a chat draws again on every update, and a message's text never changes. `repo` (`owner/name`) turns `#123` into a link to it. */
export const Markdown = memo(function Markdown({ children, repo }: { children: string; repo?: string }) {
  return <div className="flex flex-col gap-2.5 leading-relaxed break-words select-text">{parseMarkdown(children, issueLinks(repo)).map(block)}</div>;
});
