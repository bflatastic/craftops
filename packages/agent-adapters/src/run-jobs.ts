import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/**
 * Windows only. Windows forgets which process started which as soon as the one in between has ended, and a command run
 * through Git Bash always has one in between: ending an agent's process tree leaves the builds it started running.
 * A job object does keep track. One helper holds a job per agent process; every job ends with the helper, so with
 * the server too, however the server ends.
 */
const SOURCE = fileURLToPath(new URL('./job-helper.cs', import.meta.url));
let helper: ChildProcessByStdio<Writable, Readable, null> | null = null;
const settled: Array<() => void> = [];

function send(line: string): void {
  if (!helper) {
    // Windows PowerShell ships with Windows and compiles the helper as it starts: nothing to install or build
    const started = (helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -Path '${SOURCE.replaceAll("'", "''")}'; [JobHelper]::Run()`], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }));
    const gone = () => {
      if (helper === started) helper = null;
      for (const done of settled.splice(0)) done();
    };
    started.on('error', gone).on('exit', gone);
    started.stdin.on('error', () => {});
    createInterface({ input: started.stdout }).on('line', () => settled.shift()?.());
  }
  helper.stdin.write(`${line}\n`);
}

export const runJobs = {
  /** everything the process `pid` starts from now on ends with `end(pid)` */
  add: (pid: number) => send(`add\t${pid}`),
  /** ends the process and everything it started */
  end: (pid: number) => send(`end\t${pid}`),
  /** resolves once everything asked so far is done */
  settled: () =>
    new Promise<void>((resolve) => {
      settled.push(resolve);
      send('ping');
    }),
};
