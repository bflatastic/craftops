import { runActivity, type Run } from '@craftops/contracts';
import { Ban, CircleCheck, CircleDashed, CircleX, Clock, type LucideIcon } from 'lucide-react';
import { formatDuration, shortSha } from '../lib/format';
import { ROLE_LABEL } from '../lib/tasks';
import { cn, Elapsed } from '../ui';
import { useConnection } from './store';

export const RUN_STATUS = {
  running: { label: 'Running', icon: CircleDashed, tone: 'text-accent-text' },
  succeeded: { label: 'Succeeded', icon: CircleCheck, tone: 'text-success' },
  failed: { label: 'Failed', icon: CircleX, tone: 'text-danger' },
  timeout: { label: 'Timed out', icon: Clock, tone: 'text-warning' },
  cancelled: { label: 'Cancelled', icon: Ban, tone: 'text-muted' },
} as const satisfies Record<Run['status'], { label: string; icon: LucideIcon; tone: string }>;

export function RunStatus({ run }: { run: Run }) {
  const status = RUN_STATUS[run.status];
  return (
    <>
      <status.icon size={14} aria-hidden className={cn('shrink-0', status.tone)} />
      <span className="truncate">{status.label}</span>
    </>
  );
}

/** Revision runs use the implementation agent but have a distinct handoff in the flow. */
export const runRole = (run: Run): string => run.stage === 'revising' ? 'Revise' : ROLE_LABEL[run.role];
// Validation runs the repository's own build and test commands without a model.
export const runModel = (run: Run): string => (run.provider === 'none' ? 'deterministic' : `${run.provider}${run.model ? ` / ${run.model}` : ''}`);
export const runDuration = (run: Run): string => formatDuration(Date.parse(run.endedAt ?? run.heartbeatAt) - Date.parse(run.startedAt));

export const runNote = (run: Run): string | null =>
  run.status === 'succeeded' && run.sha ? `Commit ${shortSha(run.sha)}` : runActivity(run);

/** A cached snapshot only establishes elapsed time up to the last heartbeat. */
export function RunDuration({ run }: { run: Run }) {
  const live = useConnection() === 'live';
  return live && run.status === 'running' ? <Elapsed since={run.startedAt} /> : runDuration(run);
}
