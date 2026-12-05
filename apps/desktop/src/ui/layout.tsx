import { ExternalLink as ExternalIcon } from 'lucide-react';
import { useCallback, useId, useSyncExternalStore, type ReactNode } from 'react';
import { platform } from '../platform';
import { cn } from './base';
import { toast } from './feedback';

/** Whether a CSS media query matches, kept current. Only for layouts whose DOM order changes with the width; anything else is CSS. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const media = matchMedia(query);
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}

/** Scrolling page body. Reading content is capped where long lines would hurt; `wide` lets tables use the window. */
export function Page({ children, wide, className }: { children: ReactNode; wide?: boolean; className?: string }) {
  return (
    // relative: visually hidden absolute nodes inside must scroll with the page, not sit in an outer box
    <div className="relative min-h-0 flex-1 overflow-y-auto">
      <div className={cn('mx-auto flex w-full flex-col gap-8 px-6 py-5', !wide && 'max-w-[60rem]', className)}>{children}</div>
    </div>
  );
}

/** A titled region. Content is a divided list, not a card. */
export function Section({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn('flex min-w-0 flex-col', className)}>
      <div className="flex min-h-7 items-center gap-3 pb-1">
        <h2 id={id} className="font-semibold">
          {title}
        </h2>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2 text-muted">{aside}</div>
      </div>
      {children}
    </section>
  );
}

/** Divided rows with a hairline above and below. */
export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <ul aria-label={label} className="divide-y divide-line border-y border-line">
      {children}
    </ul>
  );
}

export function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <li className={cn('flex min-h-8 items-center gap-3 py-1', className)}>{children}</li>;
}

/** Label / value pairs aligned on a shared grid. */
export function DefList({ items }: { items: ReadonlyArray<readonly [label: string, value: ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[minmax(7rem,max-content)_minmax(0,1fr)] gap-x-6 gap-y-1.5">
      {items.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted">{label}</dt>
          <dd className="min-w-0 break-words">{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Open a URL in the system browser through the platform allowlist; a refusal is reported, never swallowed. */
export const openLink = (url: string) => platform.openExternal(url).catch((err: unknown) => toast.error('Could not open the link', err instanceof Error ? err.message : String(err), true));

/** Opens in the system browser through the platform allowlist (github.com and the configured server only). */
export function ExternalLink({ url, children, className }: { url: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={url}
      rel="noreferrer"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void openLink(url);
      }}
      className={cn('inline-flex min-w-0 items-center gap-1 rounded-sm text-accent-text hover:underline', className)}
    >
      <span className="truncate">{children}</span>
      <ExternalIcon size={12} aria-hidden className="shrink-0" />
    </a>
  );
}

/** Monospace for code, SHAs and paths only. */
export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('font-mono text-sm', className)}>{children}</span>;
}
