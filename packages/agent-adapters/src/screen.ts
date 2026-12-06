import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ScreenAction, ScreenPort } from '@craftops/contracts';
import { escapes } from './tool-policy';

/** Added to the instructions of a run that has the screen tools. */
export const SCREEN_PROMPT = `You can see and use the screen of this computer with the screen tools (mcp__screen__*): take a screenshot, click, drag, scroll, type, press keys, and open a file of the workspace, a program by its name or a http://localhost address. Use them when looking at the running software is the way to check the work: open what you built or changed, try it, and compare what you see with what was asked. Points are pixels of the latest screenshot, and every action answers with a new screenshot.
Only one task has the screen at a time, so a call can take a while. The person at this computer can take the screen back at any moment: when a screen tool says so, stop using the screen and finish with what you have.
Touch only the software under work: no passwords or sign-ins, no system settings, nothing in windows that are not yours. Browsers can only be looked at, and terminals and editors cannot be typed into: use your other tools for those. Say in your answer what you checked on screen.`;

/** The process that looks, clicks and types (`screen-helper.cs`). It lives as long as one run has the screen: while it runs, the ring is on. */
export interface ScreenHelper {
  /** one request; resolves with the answer's fields, rejects with the helper's reason */
  request(...fields: (string | number)[]): Promise<string[]>;
  /** Esc was pressed, or the mouse pushed into the top-left corner */
  onTakenBack(listener: () => void): void;
  /** false once the process is gone */
  alive(): boolean;
  close(): void;
}

export interface ScreenDriverOptions {
  /** starts the helper; injectable so tests need no screen */
  start?: () => ScreenHelper;
  platform?: NodeJS.Platform;
  /** a run that has not used the screen for this long gives it up */
  idleMs?: number;
  /** how long a run waits for the screen before it is told to go on without it */
  waitMs?: number;
  /** nobody gets the screen for this long after the person took it back */
  restMs?: number;
  /** how long a program gets to react before the screenshot that answers an action */
  settleMs?: number;
}

/** Looked at, never touched: a browser is signed in to GitHub and everything else as the person, and the rest decides what this service or the computer may do. */
const LOOK_ONLY = new Set([
  ...['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc', 'iexplore', 'msedgewebview2', 'chromium', 'zen', 'librewolf', 'waterfox', 'thorium'],
  ...['craftops-desktop', 'claude', 'codex', 'taskmgr', 'regedit', 'mmc', 'systemsettings', 'consent', 'credentialuibroker', 'lockapp', 'securityhealthui', '1password', 'bitwarden', 'keepass', 'keepassxc'],
]);
/** One left click at a time and the wheel: anything typed here is a command, and a double click in a folder runs a file. */
const CLICK_ONLY = new Set([
  ...['windowsterminal', 'wt', 'cmd', 'powershell', 'powershell_ise', 'pwsh', 'conhost', 'openconsole', 'mintty', 'bash', 'wsl', 'alacritty', 'wezterm-gui', 'hyper', 'tabby', 'warp'],
  ...['code', 'cursor', 'windsurf', 'zed', 'devenv', 'idea64', 'webstorm64', 'pycharm64', 'rider64', 'clion64', 'goland64', 'rustrover64', 'phpstorm64', 'studio64', 'sublime_text', 'notepad++'],
  ...['explorer', 'searchhost', 'searchapp', 'startmenuexperiencehost', 'shellexperiencehost'],
]);
type Tier = 'look' | 'click' | 'full';
/** a window whose program cannot be told (it runs as administrator, or there is none) is not touched */
const tierOf = (program: string): Tier => (!program || LOOK_ONLY.has(program) ? 'look' : CLICK_ONLY.has(program) ? 'click' : 'full');

/** Opened by a double click these run as a script or change the system, outside every rule the run's other tools have. */
const NOT_OPENED = new Set(['.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.lnk', '.url', '.reg', '.msi', '.msc', '.scr', '.pif', '.com', '.cpl', '.jar', '.py', '.sh']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const TAKEN_BACK = 'The person at this computer took the screen back. Do not use the screen again in this run; finish with what you have.';
const WIDTH = 1280;

/** What `open` may start: a web address of this computer, a file of the workspace, or a program by its bare name (so nothing can be passed to it). */
function openable(target: string, cwd: string): { target: string; folder: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    const url = URL.parse(target);
    if (!url || !/^https?:$/.test(url.protocol) || !LOCAL_HOSTS.has(url.hostname)) throw new Error('Only addresses of this computer can be opened (http://localhost…).');
    return { target: url.href, folder: cwd };
  }
  const path = resolve(cwd, target);
  if (/[\\/]/.test(target) || existsSync(path)) {
    if (escapes(cwd, target)) throw new Error('Only files inside the workspace can be opened.');
    if (!existsSync(path)) throw new Error(`There is no ${target} in the workspace.`);
    if (NOT_OPENED.has(extname(path).toLowerCase())) throw new Error('Scripts and shortcuts are not opened from the screen; run a script with your other tools.');
    return { target: path, folder: cwd };
  }
  if (!/^[\w.+-]+$/.test(target)) throw new Error('Open a file of the workspace, a program by its name alone (for example "notepad"), or a http://localhost address.');
  return { target, folder: cwd };
}

const HELPER_SOURCE = fileURLToPath(new URL('./screen-helper.cs', import.meta.url));

// Windows PowerShell ships with Windows and compiles the helper as it starts: nothing to install or build
function startHelper(): ScreenHelper {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -Path '${HELPER_SOURCE.replaceAll("'", "''")}' -ReferencedAssemblies System.Windows.Forms,System.Drawing; [ScreenHelper]::Run()`], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  // the helper says "ok ready" once by itself: the first entry is for that line
  const pending: Array<{ resolve(fields: string[]): void; reject(error: Error): void }> = [{ resolve() {}, reject() {} }];
  let takenBack = () => {};
  let dead: Error | null = null;
  const fail = (error: Error) => {
    dead ??= error;
    for (const waiting of pending.splice(0)) waiting.reject(dead);
  };
  child.on('error', () => fail(new Error('The screen helper could not be started.')));
  child.on('exit', () => fail(new Error('The screen helper stopped.')));
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    const [kind, ...fields] = line.split('\t');
    if (kind === 'event') return takenBack();
    const next = pending.shift();
    if (kind === 'ok') next?.resolve(fields);
    else next?.reject(new Error(fields.join(' ') || 'The screen helper gave no answer.'));
  });
  return {
    request: (...fields) =>
      new Promise((resolve, reject) => {
        if (dead) return reject(dead);
        pending.push({ resolve, reject });
        child.stdin.write(`${fields.join('\t')}\n`);
      }),
    onTakenBack: (listener) => void (takenBack = listener),
    alive: () => !dead,
    close: () => void child.kill(),
  };
}

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

// shortcut: the main screen only, and a server on Windows only; add the other screens and a macOS/Linux helper when someone runs the server there
export function createScreenDriver(opts: ScreenDriverOptions = {}): ScreenPort {
  const { start = startHelper, platform = process.platform, idleMs = 120_000, waitMs = 180_000, restMs = 300_000, settleMs = 500 } = opts;
  let lease: { runId: string; helper: ScreenHelper; idle?: NodeJS.Timeout } | null = null;
  let restUntil = 0;
  /** runs the screen was taken back from: they do not get it again */
  const revoked = new Set<string>();
  const listeners = new Set<(runId: string) => void>();

  const end = () => {
    clearTimeout(lease?.idle);
    lease?.helper.close();
    lease = null;
  };

  /** The helper of the run's lease, taking the screen first. shortcut: waiting runs poll, so the one that asked first is not always next. */
  async function take(runId: string, signal: AbortSignal): Promise<ScreenHelper> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (revoked.has(runId)) throw new Error(TAKEN_BACK);
      // a helper that died is replaced: the run keeps the screen
      if (lease?.runId === runId && !lease.helper.alive()) end();
      if (lease?.runId === runId) break;
      if (!lease && Date.now() >= restUntil) {
        const helper = start();
        const mine = (lease = { runId, helper });
        helper.onTakenBack(() => {
          if (lease !== mine) return;
          revoked.add(runId);
          restUntil = Date.now() + restMs;
          end();
          for (const listener of listeners) listener(runId);
        });
        try {
          await helper.request('hold', 1);
          // sets the scale between screenshot pixels and real ones before the first click
          await helper.request('shot', WIDTH);
        } catch (error) {
          if (lease === mine) end();
          throw error;
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error('The screen is in use or was just taken back by the person at this computer. Go on without it.');
      await sleep(Math.min(500, Math.max(1, deadline - Date.now())), undefined, { signal });
    }
    const mine = lease;
    clearTimeout(mine.idle);
    mine.idle = setTimeout(() => lease === mine && end(), idleMs);
    mine.idle.unref();
    return mine.helper;
  }

  return {
    available: () => (platform === 'win32' ? { ok: true, detail: 'Agents can use this computer’s screen where the rules allow it.' } : { ok: false, detail: 'Screen control needs a server on Windows.' }),

    async act(runId, action, { cwd, signal }) {
      if (platform !== 'win32') throw new Error('Screen control needs a server on Windows.');
      // checked before the screen is taken: a refused request shows no ring
      const opening = action.action === 'open' ? openable(action.target.trim(), cwd) : null;
      if (action.action === 'key' && /(^|\+)\s*(win|cmd|meta)\s*(\+|$)/i.test(action.keys)) throw new Error('The Windows key is not available. Use the open tool to start a program.');

      const helper = await take(runId, signal);
      const one = async (...fields: (string | number)[]) => (await helper.request(...fields))[0] ?? '';
      const need = (program: string, tier: Tier, what: string) => {
        const has = tierOf(program);
        if (has === 'full' || has === tier) return;
        const why = has === 'look' ? 'can only be looked at' : 'takes single left clicks and scrolling only';
        throw new Error(`${program || 'That window'} ${why}, so ${what} is not allowed there. Use your other tools, or the software you are working on.`);
      };
      const at = (x: number, y: number) => one('at', Math.round(x), Math.round(y));

      let text = 'Done.';
      try {
        switch (action.action) {
          case 'screenshot':
            text = 'The screen now.';
            break;
          case 'click': {
            const { button = 'left', count = 1 } = action;
            need(await at(action.x, action.y), button === 'left' && count === 1 ? 'click' : 'full', count > 1 ? 'a double click' : `a ${button} click`);
            await helper.request('click', Math.round(action.x), Math.round(action.y), button, count);
            break;
          }
          case 'drag':
            need(await at(action.x, action.y), 'full', 'dragging');
            need(await at(action.toX, action.toY), 'full', 'dragging');
            await helper.request('drag', Math.round(action.x), Math.round(action.y), Math.round(action.toX), Math.round(action.toY));
            break;
          case 'scroll':
            // reading further down is looking, whatever the window
            await helper.request('scroll', Math.round(action.x), Math.round(action.y), action.amount);
            break;
          case 'type':
            need(await one('fg'), 'full', 'typing');
            await helper.request('type', base64(action.text));
            break;
          case 'key':
            need(await one('fg'), 'full', 'pressing keys');
            await helper.request('key', action.keys.replace(/\s+/g, ''));
            break;
          case 'open':
            await helper.request('open', base64(opening!.target), base64(''), base64(opening!.folder));
            text = `Opened ${action.target.trim()}.`;
            break;
        }
        if (action.action !== 'screenshot') await sleep(action.action === 'open' ? settleMs * 4 : settleMs, undefined, { signal });
        const [width, height, image] = await helper.request('shot', WIDTH);
        return { text: `${text} Screenshot: ${width}×${height} pixels.`, image };
      } catch (error) {
        // taken back in the middle of an action: say that, not that the helper is gone
        throw revoked.has(runId) ? new Error(TAKEN_BACK) : error;
      }
    },

    release(runId) {
      revoked.delete(runId);
      if (lease?.runId === runId) end();
    },

    onTakenBack(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
