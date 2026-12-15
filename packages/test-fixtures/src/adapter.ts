import { ZERO_USAGE } from '@craftops/contracts';
import type { AgentAdapter, AgentRunRequest, AgentRunResult, FailureClass, ImplementOutput, Provider, ReviewOutput, PlanOutput, TriageOutput, Usage } from '@craftops/contracts';
import type { FakeWorkspace } from './workspace';

type Role = AgentRunRequest['role'];

export interface FakeStep {
  /** final answer; defaults to a valid, approving output for the role */
  output?: unknown | ((req: AgentRunRequest) => unknown);
  delayMs?: number;
  /** the run does not finish before this settles (tests hold a run open with it) */
  until?: Promise<unknown>;
  fail?: { failureClass: FailureClass; detail?: string; retryAfterMs?: number };
  /** streamed evenly across `delayMs` */
  logs?: string[];
  tools?: Array<{ name: string; summary: string }>;
  usage?: Partial<Usage>;
  /** what the agent "did", e.g. write a file into `req.cwd` so a real-git test has a real diff */
  effect?: (req: AgentRunRequest) => void | Promise<void>;
  /** a hung process that answers after it was told to stop */
  ignoreAbort?: boolean;
  sessionRef?: string | null;
}
export type FakeScript = Partial<Record<Role, FakeStep | FakeStep[] | ((req: AgentRunRequest, call: number) => FakeStep)>>;

export interface FakeAdapter extends AgentAdapter {
  /** replaceable at any time */
  script: FakeScript;
  availability: { ok: boolean; detail: string };
  readonly calls: AgentRunRequest[];
  /** runs in flight right now / the most that ever were */
  active: number;
  maxActive: number;
}

/** The work item the core named in the prompt header ("Issue #12 in owner/name", "Pull request #12 in owner/name", "Feature 3 in owner/name", "Bug fix 3 in owner/name"). */
export const workItemRefOf = (req: Pick<AgentRunRequest, 'prompt'>): { number: number; repo: string } | null => {
  const match = /^(?:Issue #|Pull request #|Feature |Bug fix )(\d+) in (\S+)/m.exec(req.prompt);
  return match ? { number: Number(match[1]), repo: match[2]! } : null;
};
/** true for a feature task, whose number is its own count and not a GitHub item's */
export const isFeature = (req: Pick<AgentRunRequest, 'prompt'>): boolean => req.prompt.startsWith('Feature ');
export const workItemNumberOf = (req: Pick<AgentRunRequest, 'prompt'>): number | null => workItemRefOf(req)?.number ?? null;

/** true when the prompt carries operator messages this run has to answer (see the orchestrator's prompts) */
export const operatorWrote = (req: Pick<AgentRunRequest, 'prompt'>): boolean => req.prompt.includes('[new] ');

export const defaultOutput = (req: AgentRunRequest): TriageOutput | ImplementOutput | ReviewOutput | PlanOutput | { tasks: never[]; summary: string } => {
  const n = workItemNumberOf(req);
  if (req.role === 'plan') {
    if (req.prompt.includes('<<<UNTRUSTED GOAL ')) {
      return { summary: 'Demo mode cannot inspect a real checkout. Use a live server to plan tasks.', tasks: [] };
    }
    return {
      documents: ['ROADMAP.md'],
      areas: [],
      features: [
        { title: 'Export the canvas as PNG', brief: 'Add an Export action that saves the current canvas as a PNG file. Done when the file opens in an image viewer.', source: 'ROADMAP.md', milestone: null, issue: null },
        { title: 'Keyboard shortcuts for zoom', brief: 'Ctrl + and Ctrl - zoom the canvas in steps of 10%. Done when both work and are listed in the shortcuts help.', source: 'ROADMAP.md', milestone: null, issue: null },
      ],
      summary: 'Read ROADMAP.md. Two entries are still open; the rest is already in the code.',
    };
  }
  if (req.role === 'triage') {
    return { eligible: true, askReporter: null, needsApproval: null, ineligibleReason: null, classification: 'feature', complexity: 'small', scope: [n === null ? '*' : `src/${isFeature(req) ? 'feature' : 'issue'}-${n}/`], duplicateOf: null, dependsOn: [], summary: 'Small, self-contained change.' };
  }
  if (req.role === 'implement') return { summary: 'Implement the requested change', plan: 'Edit the module and add a test.', commitTitle: '', description: '', commitType: 'feat', choices: [], testsChanged: true, askReporter: null, needsHuman: null, reply: operatorWrote(req) ? 'Understood. I made the change you asked for.' : null };
  return { verdict: 'approve', summary: 'The change does what the issue asks and is covered by tests.', findings: [] };
};

/** Resolves true when the signal aborted first. Timers are unref'd so a forgotten fake never keeps a process alive. */
const sleep = (ms: number, signal: AbortSignal | null): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(true);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
const aborted = (signal: AbortSignal): Promise<true> => new Promise((resolve) => (signal.aborted ? resolve(true) : signal.addEventListener('abort', () => resolve(true), { once: true })));

/** With a fake `workspace`, a run that may write and succeeds leaves edits in its worktree, as a real agent does. */
export function createFakeAdapter(provider: Provider, script: FakeScript = {}, workspace?: Pick<FakeWorkspace, 'edit'>): FakeAdapter {
  const counts: Partial<Record<Role, number>> = {};
  let sessions = 0;
  const adapter: FakeAdapter = {
    provider,
    script,
    availability: { ok: true, detail: `Simulated ${provider} agent` },
    calls: [],
    active: 0,
    maxActive: 0,
    available: async () => adapter.availability,
    async run(req, { signal, onEvent }): Promise<AgentRunResult> {
      const call = counts[req.role] ?? 0;
      counts[req.role] = call + 1;
      adapter.calls.push(req);
      const entry = adapter.script[req.role];
      const step: FakeStep = typeof entry === 'function' ? entry(req, call) : Array.isArray(entry) ? (entry[Math.min(call, entry.length - 1)] ?? {}) : (entry ?? {});
      const usage: Usage = { ...ZERO_USAGE, inputTokens: 1200, outputTokens: 300, costUsd: 0.01, ...step.usage };
      const sessionRef = step.sessionRef === undefined ? (req.resumeSession ?? `${provider}-session-${++sessions}`) : step.sessionRef;
      const stop = step.ignoreAbort ? null : signal;
      const cancelled = (): AgentRunResult => ({ status: 'cancelled', failureClass: 'cancelled', failureDetail: 'Run was cancelled', retryAfterMs: null, output: null, usage: ZERO_USAGE, sessionRef });

      adapter.maxActive = Math.max(adapter.maxActive, ++adapter.active);
      try {
        for (const tool of step.tools ?? []) onEvent({ type: 'tool', ...tool });
        const logs = step.logs ?? [];
        const pause = (step.delayMs ?? 0) / (logs.length + 1);
        for (const line of logs) {
          if (pause > 0 && (await sleep(pause, stop))) return cancelled();
          onEvent({ type: 'log', line });
        }
        if (pause > 0 && (await sleep(pause, stop))) return cancelled();
        if (step.until && (await Promise.race([step.until.then(() => false), ...(stop ? [aborted(stop)] : [])]))) return cancelled();
        if (stop?.aborted) return cancelled();
        onEvent({ type: 'usage', usage });
        if (step.fail) {
          const { failureClass, detail, retryAfterMs } = step.fail;
          return { status: failureClass === 'timeout' ? 'timeout' : 'failed', failureClass, failureDetail: detail ?? `Simulated ${failureClass}`, retryAfterMs: retryAfterMs ?? null, output: null, usage, sessionRef };
        }
        await step.effect?.(req);
        if (!req.readOnly && req.cwd !== null) workspace?.edit(req.cwd);
        const output = typeof step.output === 'function' ? (step.output as (r: AgentRunRequest) => unknown)(req) : (step.output ?? defaultOutput(req));
        return { status: 'succeeded', failureClass: null, failureDetail: null, retryAfterMs: null, output, usage, sessionRef };
      } finally {
        adapter.active--;
      }
    },
  };
  return adapter;
}
