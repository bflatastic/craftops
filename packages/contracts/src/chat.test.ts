import { describe, expect, it } from 'vitest';
import { CHAT_LIMITS, chatEntries, chatFilesProblem, choiceAnswer, openChoices, runActivity, runSteps, splitChat, toolLabel, toolLogLine, type ChatMessage, type Run } from './task';

const message = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, taskId: 't1', role: 'user', agent: null, author: 'phone', text: id, attachments: [], choices: [], status: 'queued', runId: null, createdAt: '2026-12-05T10:00:00.000Z', ...over });

describe('chat helpers', () => {
  it('keeps compact activity useful without hiding failures or changing raw logs', () => {
    const run = { status: 'running', lastActivity: 'shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command pnpm test', failureClass: null, failureDetail: null } as const;
    expect(runActivity(run)).toBe('pnpm test');
    expect(runActivity({ ...run, failureDetail: 'Build failed' })).toBe('Build failed');
    expect(runActivity({ ...run, lastActivity: 'shell: "C:\\Program Files\\WindowsApps' })).toBe('Running a command');
    expect(runActivity({ ...run, lastActivity: 'StructuredOutput: ' })).toBe('Preparing report');
    expect(runActivity({ ...run, lastActivity: 'StructuredOutput: Checked 4 files' })).toBe('Checked 4 files');
    expect(runActivity({ ...run, lastActivity: 'Editing src/App.tsx' })).toBe('Editing src/App.tsx');
  });

  it('offers the courses of a question while the task waits on it and nothing was said since', () => {
    const choices = [{ label: 'Embed the font (Recommended)', description: 'Shows in every build.' }, { label: 'Use craft-fonts', description: 'Needs a change there first.' }];
    const asked = [message('first'), message('question', { role: 'agent', status: 'delivered', choices })];
    expect(openChoices({ state: 'blocked' }, asked)).toEqual(choices);
    // answered, or started again some other way: there is nothing left to pick
    expect(openChoices({ state: 'blocked' }, [...asked, message('my answer')])).toEqual([]);
    expect(openChoices({ state: 'implementing' }, asked)).toEqual([]);
    expect(openChoices({ state: 'blocked' }, [])).toEqual([]);
    // the answer is the course as the agent named it, without its mark
    expect(choices.map(choiceAnswer)).toEqual(['Embed the font', 'Use craft-fonts']);
  });

  it('keeps in the thread what was answered or is being read, and lists the rest as waiting', () => {
    const messages = [message('answered', { status: 'delivered', runId: 'old' }), message('reply', { role: 'agent', status: 'delivered' }), message('being read', { runId: 'run1' }), message('left by a stopped run', { runId: 'old' }), message('new')];
    const ids = ({ thread, waiting }: ReturnType<typeof splitChat>) => [thread.map((m) => m.id), waiting.map((m) => m.id)];
    expect(ids(splitChat(messages, 'run1'))).toEqual([['answered', 'reply', 'being read'], ['left by a stopped run', 'new']]);
    // no run is working: every unanswered message waits
    expect(ids(splitChat(messages, undefined))).toEqual([['answered', 'reply'], ['being read', 'left by a stopped run', 'new']]);
  });

  it('puts the work behind the thread: a run with its report, once, and a run that said nothing where it ended', () => {
    const run = (id: string, endedAt: string | null) => ({ id, endedAt }) as Run;
    const said = (id: string, runId: string, createdAt: string) => message(id, { role: 'agent', status: 'delivered', runId, createdAt });
    const thread = [message('asked', { status: 'delivered', runId: 'r1', createdAt: '2026-12-05T10:00:00.000Z' }), said('report', 'r1', '2026-12-05T10:05:00.000Z'), said('second word', 'r1', '2026-12-05T10:05:01.000Z'), said('old report', 'r0', '2026-12-05T10:20:00.000Z')];
    const runs = [run('r1', '2026-12-05T10:05:00.000Z'), run('timed out', '2026-12-05T10:10:00.000Z'), run('working', null), run('not kept', '2026-12-05T10:11:00.000Z'), run('r0', '2026-12-05T09:00:00.000Z')];
    expect(chatEntries(thread, runs, ['r1', 'timed out', 'working']).map((e) => [e.key, e.run?.id ?? null])).toEqual([
      // the operator's message was read by r1, but is not its report
      ['asked', null],
      ['report', 'r1'],
      ['second word', null],
      ['timed out', 'timed out'],
      // a run from before steps were kept is only its report
      ['old report', null],
    ]);
    // a server from before the steps were kept sends no list: the thread is the messages alone
    expect(chatEntries(thread, runs).map((e) => e.run)).toEqual([null, null, null, null]);
  });

  it('refuses too many files and too many bytes, and nothing else', () => {
    expect(chatFilesProblem([])).toBeNull();
    expect(chatFilesProblem(Array.from({ length: CHAT_LIMITS.files }, () => ({ size: 1 })))).toBeNull();
    expect(chatFilesProblem(Array.from({ length: CHAT_LIMITS.files + 1 }, () => ({ size: 1 })))).toMatch(/files at most/);
    expect(chatFilesProblem([{ size: CHAT_LIMITS.bytes }])).toBeNull();
    expect(chatFilesProblem([{ size: CHAT_LIMITS.bytes }, { size: 1 }])).toMatch(/MB together/);
  });
  it('reads a run log back as what the agent said and the tools it used', () => {
    const lines = ['Looking at the zoom code.', 'It rounds twice.', toolLogLine('Read', 'src/zoom.ts'), toolLogLine('mcp__screen__screenshot', ''), 'Fixed.', '[not a tool] because of the space'];
    expect(runSteps(lines)).toEqual([
      { kind: 'said', text: 'Looking at the zoom code.\nIt rounds twice.' },
      { kind: 'tool', name: 'Read', summary: 'src/zoom.ts' },
      { kind: 'tool', name: 'mcp__screen__screenshot', summary: '' },
      { kind: 'said', text: 'Fixed.\n[not a tool] because of the space' },
    ]);
    expect(['Bash', 'apply_patch', 'mcp__screen__screenshot', 'github.list_issues'].map(toolLabel)).toEqual(['Run', 'Edit', 'Screenshot', 'List issues']);
  });
});
