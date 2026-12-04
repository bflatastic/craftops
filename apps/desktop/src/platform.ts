/**
 * The only seam to the native shell. Every Tauri API is loaded with a dynamic import inside an `isTauri` branch,
 * so the plain-browser build (dev only) never loads them.
 */
const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) => (await import('@tauri-apps/api/core')).invoke<T>(cmd, args);

/**
 * Opener allowlist: GitHub and the configured server only. The native opener capability is https-only, so an
 * http:// server URL is never handed to the shell (`httpsOnly`). Exported for tests.
 */
export function isAllowedUrl(url: string, serverUrl: string | null, httpsOnly = isTauri): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && u.hostname === 'github.com') return true;
    if (httpsOnly && u.protocol !== 'https:') return false;
    return !!serverUrl && u.origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

let serverUrl: string | null = null;
type PendingUpdate = { version: string; downloadAndInstall: () => Promise<void> };
let pendingUpdate: PendingUpdate | null = null;

export const platform = {
  isTauri,
  /** macOS shows ⌘, everything else Ctrl */
  isMac: typeof navigator !== 'undefined' && /mac/i.test(navigator.platform),

  /** the session tells the opener which server origin is allowed */
  setServerUrl(url: string | null) {
    serverUrl = url;
  },

  secrets: {
    // browser dev fallback is sessionStorage: gone when the tab closes, never the keychain
    get: (key: string): Promise<string | null> => (isTauri ? invoke<string | null>('secret_get', { key }) : Promise.resolve(sessionStorage.getItem(key))),
    set: (key: string, value: string): Promise<void> => (isTauri ? invoke<void>('secret_set', { key, value }) : Promise.resolve(sessionStorage.setItem(key, value))),
    delete: (key: string): Promise<void> => (isTauri ? invoke<void>('secret_delete', { key }) : Promise.resolve(sessionStorage.removeItem(key))),
  },

  async notify(title: string, body: string): Promise<void> {
    if (!isTauri) return console.info(`[notify] ${title} — ${body}`);
    const n = await import('@tauri-apps/plugin-notification');
    if ((await n.isPermissionGranted()) || (await n.requestPermission()) === 'granted') n.sendNotification({ title, body });
  },

  async openExternal(url: string): Promise<void> {
    if (!isAllowedUrl(url, serverUrl)) throw new Error('Only https://github.com and the configured server (over https in the desktop app) can be opened');
    if (isTauri) await (await import('@tauri-apps/plugin-opener')).openUrl(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  },

  autostart: {
    isEnabled: async (): Promise<boolean> => (isTauri ? (await import('@tauri-apps/plugin-autostart')).isEnabled() : false),
    enable: async (): Promise<void> => (await import('@tauri-apps/plugin-autostart')).enable(),
    disable: async (): Promise<void> => (await import('@tauri-apps/plugin-autostart')).disable(),
  },

  updater: {
    async check(): Promise<{ available: boolean; version: string } | null> {
      if (!isTauri) return null;
      pendingUpdate = await (await import('@tauri-apps/plugin-updater')).check();
      return pendingUpdate ? { available: true, version: pendingUpdate.version } : { available: false, version: '' };
    },
    async install(): Promise<void> {
      if (!pendingUpdate) throw new Error('No update has been found yet');
      await pendingUpdate.downloadAndInstall();
      await (await import('@tauri-apps/plugin-process')).relaunch();
    },
  },

  /** Native menu / tray actions: `pause-toggle`, `command-palette`, `settings`, `navigate:<route>`. Returns the unlisten function. */
  onMenu(handler: (action: string) => void): () => void {
    if (!isTauri) return () => {};
    let off: (() => void) | undefined;
    let cancelled = false;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<string>('menu', (e) => handler(e.payload)).then((unlisten) => (cancelled ? unlisten() : (off = unlisten))),
    );
    return () => {
      cancelled = true;
      off?.();
    };
  },

  setTray(status: { paused: boolean; attention: number; running: number }): void {
    if (isTauri) void invoke('set_tray_status', status).catch(() => {});
  },
};
