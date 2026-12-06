import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ScreenAction } from '@craftops/contracts';
import { createScreenDriver } from './screen';
import type { ScreenDriverOptions } from './screen';

const cwd = mkdtempSync(join(tmpdir(), 'craftops-screen-'));
for (const file of ['app.exe', 'run.bat']) writeFileSync(join(cwd, file), '');
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const text = (base64: string) => Buffer.from(base64, 'base64').toString('utf8');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The driver on helpers that only record what they were asked; `windows` is what the fake screen shows. */
function setup(over: ScreenDriverOptions = {}) {
  const helpers: Array<{ sent: string[][]; open: boolean; takeBack(): void }> = [];
  const windows = { front: 'myapp', under: 'myapp' };
  const driver = createScreenDriver({
    platform: 'win32', settleMs: 0, waitMs: 30,
    start: () => {
      const helper = { sent: [] as string[][], open: true, takeBack: () => {} };
      helpers.push(helper);
      return {
        request: async (...fields) => {
          helper.sent.push(fields.map(String));
          return fields[0] === 'shot' ? ['1280', '720', 'UE5H'] : fields[0] === 'fg' ? [windows.front] : fields[0] === 'at' ? [windows.under] : [''];
        },
        onTakenBack: (listener) => void (helper.takeBack = listener),
        alive: () => helper.open,
        close: () => void (helper.open = false),
      };
    },
    ...over,
  });
  const act = (runId: string, action: ScreenAction) => driver.act(runId, action, { cwd, signal: new AbortController().signal });
  /** the input requests of the first helper, without the looking */
  const inputs = () => helpers[0]!.sent.filter(([kind]) => !['hold', 'shot', 'fg', 'at'].includes(kind!));
  return { driver, helpers, windows, act, inputs };
}

describe('screen driver', () => {
  it('lends the screen to one run at a time, ring on, and to the next when that run ends', async () => {
    const s = setup();
    expect(await s.act('a', { action: 'screenshot' })).toEqual({ text: 'The screen now. Screenshot: 1280×720 pixels.', image: 'UE5H' });
    // the ring goes on and the scale is set before anything else
    expect(s.helpers[0]!.sent.map((fields) => fields.join(' '))).toEqual(['hold 1', 'shot 1280', 'shot 1280']);
    await s.act('a', { action: 'screenshot' });
    expect(s.helpers).toHaveLength(1);

    await expect(s.act('b', { action: 'screenshot' })).rejects.toThrow(/in use/);
    s.driver.release('a');
    expect(s.helpers[0]!.open).toBe(false);
    await s.act('b', { action: 'screenshot' });
    expect(s.helpers).toHaveLength(2);
  });

  it('gives up a screen that is not used, and replaces a helper that died', async () => {
    const s = setup({ idleMs: 15 });
    await s.act('a', { action: 'screenshot' });
    await sleep(60);
    expect(s.helpers[0]!.open).toBe(false);
    await s.act('b', { action: 'screenshot' });

    s.helpers[1]!.open = false;
    await s.act('b', { action: 'screenshot' });
    expect(s.helpers).toHaveLength(3);
  });

  it('only looks at browsers, and only clicks in terminals, editors and the shell', async () => {
    const s = setup();
    Object.assign(s.windows, { front: 'chrome', under: 'chrome' });
    await expect(s.act('a', { action: 'click', x: 10, y: 10 })).rejects.toThrow(/chrome can only be looked at/);
    await expect(s.act('a', { action: 'type', text: 'gh pr merge' })).rejects.toThrow(/typing is not allowed/);
    await expect(s.act('a', { action: 'key', keys: 'enter' })).rejects.toThrow(/can only be looked at/);
    await s.act('a', { action: 'scroll', x: 10, y: 10, amount: 3 });

    Object.assign(s.windows, { front: 'windowsterminal', under: 'explorer' });
    await s.act('a', { action: 'click', x: 10.4, y: 20.6 });
    await expect(s.act('a', { action: 'click', x: 10, y: 10, count: 2 })).rejects.toThrow(/a double click is not allowed/);
    await expect(s.act('a', { action: 'click', x: 10, y: 10, button: 'right' })).rejects.toThrow(/single left clicks/);
    await expect(s.act('a', { action: 'drag', x: 1, y: 1, toX: 9, toY: 9 })).rejects.toThrow(/dragging/);
    await expect(s.act('a', { action: 'type', text: 'del /s' })).rejects.toThrow(/typing is not allowed/);

    // a window whose program cannot be told (it runs as administrator) is not touched
    s.windows.under = '';
    await expect(s.act('a', { action: 'click', x: 10, y: 10 })).rejects.toThrow(/That window can only be looked at/);
    expect(s.inputs()).toEqual([['scroll', '10', '10', '3'], ['click', '10', '21', 'left', '1']]);
  });

  it('uses the software under work freely, except for the Windows key', async () => {
    const s = setup();
    await s.act('a', { action: 'click', x: 5, y: 6, button: 'right' });
    await s.act('a', { action: 'drag', x: 1, y: 2, toX: 3, toY: 4 });
    await s.act('a', { action: 'type', text: 'héllo\tworld' });
    await s.act('a', { action: 'key', keys: 'Ctrl + S' });
    const [click, drag, type, key] = s.inputs();
    expect([click, drag, key]).toEqual([['click', '5', '6', 'right', '1'], ['drag', '1', '2', '3', '4'], ['key', 'Ctrl+S']]);
    expect(text(type![1]!)).toBe('héllo\tworld');

    const fresh = setup();
    for (const keys of ['win+r', 'ctrl+WIN+d', 'meta']) await expect(fresh.act('a', { action: 'key', keys })).rejects.toThrow(/Windows key/);
    // refused before the screen was taken: no ring was shown
    expect(fresh.helpers).toHaveLength(0);
  });

  it('opens files of the workspace, programs by their bare name and addresses of this computer, nothing else', async () => {
    const s = setup();
    expect((await s.act('a', { action: 'open', target: 'app.exe' })).text).toMatch(/^Opened app\.exe\./);
    await s.act('a', { action: 'open', target: 'notepad' });
    await s.act('a', { action: 'open', target: 'http://localhost:5173/editor' });
    expect(s.inputs().map(([kind, target, args, folder]) => [kind, text(target!), text(args!), text(folder!)])).toEqual([
      ['open', join(cwd, 'app.exe'), '', cwd],
      ['open', 'notepad', '', cwd],
      ['open', 'http://localhost:5173/editor', '', cwd],
    ]);

    const refused: Array<[string, RegExp]> = [
      ['../other/app.exe', /inside the workspace/],
      ['C:\\Windows\\System32\\calc.exe', /inside the workspace/],
      ['missing/app.exe', /There is no/],
      ['run.bat', /Scripts and shortcuts/],
      ['https://example.com/?q=secret', /Only addresses of this computer/],
      ['http://localhost@example.com/', /Only addresses of this computer/],
      ['file:///C:/Windows/win.ini', /Only addresses of this computer/],
      ['notepad secrets.txt', /by its name alone/],
      ['ms-settings:privacy', /by its name alone/],
    ];
    const fresh = setup();
    for (const [target, reason] of refused) await expect(fresh.act('a', { action: 'open', target }), target).rejects.toThrow(reason);
    expect(fresh.helpers).toHaveLength(0);
  });

  it('hands the screen back to the person: that run is done with it, and nobody takes it for a while', async () => {
    const s = setup();
    const takenFrom: string[] = [];
    const stop = s.driver.onTakenBack((runId) => void takenFrom.push(runId));
    await s.act('a', { action: 'screenshot' });
    s.helpers[0]!.takeBack();
    expect(takenFrom).toEqual(['a']);
    expect(s.helpers[0]!.open).toBe(false);
    await expect(s.act('a', { action: 'screenshot' })).rejects.toThrow(/took the screen back/);
    await expect(s.act('b', { action: 'screenshot' })).rejects.toThrow(/was just taken back/);
    expect(s.helpers).toHaveLength(1);

    // after the rest another run may have it; a listener that left hears nothing more
    const rested = setup({ restMs: 0 });
    stop();
    await rested.act('a', { action: 'screenshot' });
    rested.helpers[0]!.takeBack();
    await rested.act('b', { action: 'screenshot' });
    expect(rested.helpers).toHaveLength(2);
    expect(takenFrom).toEqual(['a']);
  });

  it('is not offered where the server does not run on Windows', async () => {
    const s = setup({ platform: 'linux' });
    expect(s.driver.available()).toEqual({ ok: false, detail: 'Screen control needs a server on Windows.' });
    expect(createScreenDriver({ platform: 'win32' }).available().ok).toBe(true);
    await expect(s.act('a', { action: 'screenshot' })).rejects.toThrow(/needs a server on Windows/);
    expect(s.helpers).toHaveLength(0);
  });
});
