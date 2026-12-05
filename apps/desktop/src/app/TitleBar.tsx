import { Copy, Minus, Square, X, type LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { platform } from '../platform';
import { cn } from '../ui';

/** Fixed layers that span the window height start below the title bar, which stays usable above every overlay. */
export const BELOW_TITLE_BAR = platform.nativeTitleBar ? 'top-0' : 'top-8';

function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => platform.window.onMaximized(setMaximized), []);
  const controls: ReadonlyArray<readonly [label: string, Icon: LucideIcon, run: () => Promise<void>, hover: string]> = [
    ['Minimize', Minus, platform.window.minimize, 'hover:bg-active hover:text-fg'],
    [maximized ? 'Restore' : 'Maximize', maximized ? Copy : Square, platform.window.toggleMaximize, 'hover:bg-active hover:text-fg'],
    ['Close', X, platform.window.close, 'hover:bg-danger hover:text-bg'],
  ];
  return (
    <div className="flex h-full">
      {controls.map(([label, Icon, run, hover]) => (
        // out of the tab order, like native caption buttons: the system shortcuts (Alt+F4, Win+arrows) still apply
        <button key={label} type="button" tabIndex={-1} aria-label={label} title={label} onClick={() => void run()} className={cn('flex h-full w-11 items-center justify-center text-muted', hover)}>
          <Icon size={label === 'Close' || label === 'Minimize' ? 15 : 12} aria-hidden />
        </button>
      ))}
    </div>
  );
}

/**
 * The window's title bar on Windows and Linux, where the native one is switched off (lib.rs): it drags the window,
 * maximizes on double-click and holds the window buttons. macOS keeps its own, so nothing is drawn there.
 * In the browser (development) it shows without buttons, so the layout matches the desktop app.
 */
export function TitleBar() {
  if (platform.nativeTitleBar) return null;
  return (
    // above every portal (menus, dialogs and their backdrops): a modal must not take the window buttons away
    <div data-tauri-drag-region className="lit relative z-60 flex h-8 shrink-0 select-none items-center border-b border-line bg-surface">
      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-2 px-3 text-sm font-semibold">
        <span aria-hidden className="gloss pointer-events-none flex size-4.5 items-center justify-center rounded-sm bg-accent text-xs text-on-accent">
          C
        </span>
        CraftOps
      </div>
      {platform.isTauri && <WindowControls />}
    </div>
  );
}
