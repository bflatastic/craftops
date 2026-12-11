import { ROLE_RANK, canRetry, isActive, isTerminal, type DeviceRole, type TaskAction, type TaskState } from '@craftops/contracts';

export type ActionId = TaskAction['action'];

export const ACTION_LABELS: Record<ActionId, string> = { start: 'Start', run_now: 'Run now', approve: 'Approve', pause: 'Pause', resume: 'Resume', retry: 'Retry', take_over: 'Take over', follow_up: 'Follow up', skip_ci: 'Skip CI', reprioritize: 'Change priority', cancel: 'Cancel task', delete: 'Delete task' };
/** Shown from the tap until the server's own update arrives. */
export const ACTION_PENDING: Record<ActionId, string> = { start: 'Starting…', run_now: 'Starting…', approve: 'Approving…', pause: 'Pausing…', resume: 'Resuming…', retry: 'Retrying…', take_over: 'Taking over…', follow_up: 'Starting the follow-up…', skip_ci: 'Skipping CI…', reprioritize: 'Saving…', cancel: 'Cancelling…', delete: 'Deleting…' };

/**
 * Actions the task state machine allows from `state`, most useful first. `startable`: the task waits for the user's
 * go-ahead (see `waitsForStart`), which then comes first. `runnable`: only its turn keeps the task from running (see
 * `canRunNow`), so it can be run ahead of the agent limit. `retryable`: see `canRetry`, which needs the task to tell
 * the user's own pull request from someone else's. `approvable`: the task waits for the user's approval (see
 * `awaitsApproval`), which is then offered in place of a retry: both send it to work. `takeable`: someone else's pull
 * request that waits for its author (see `canTakeOver`), which can be fixed here instead. `followable`: a merged pull
 * request whose review left findings open (see `canFollowUp`), the one thing a finished task can still start.
 * Advisory only: the server decides, and answers ok=false with its reason for anything it refuses.
 */
export function legalActions(state: TaskState, role: DeviceRole = 'admin', startable = false, retryable = canRetry({ state }), approvable = false, runnable = startable, takeable = false, followable = false): ActionId[] {
  // deleting is an admin's call, and an agent at work has to be stopped first: cancel, then delete
  const remove: ActionId[] = ROLE_RANK[role] >= ROLE_RANK.admin && !isActive(state) ? ['delete'] : [];
  if (isTerminal(state)) return followable ? ['follow_up', ...remove] : remove;
  const retry: ActionId[] = approvable ? ['approve'] : retryable ? ['retry'] : takeable ? ['take_over'] : [];
  const start: ActionId[] = [...(startable ? (['start'] as const) : []), ...(runnable ? (['run_now'] as const) : [])];
  const skip: ActionId[] = state === 'waiting_ci' ? ['skip_ci'] : [];
  return [...start, ...retry, ...skip, state === 'paused' ? 'resume' : 'pause', 'reprioritize', 'cancel', ...remove];
}

/** Why this device cannot use controls right now, in plain language; null when it can. `needs` is the role the controls ask for. */
export function controlBlock(role: DeviceRole, live: boolean, needs: 'operator' | 'admin' = 'operator'): string | null {
  if (ROLE_RANK[role] < ROLE_RANK.operator) return 'This device is paired as a viewer, so it can only read. Pair it again with an operator code to control tasks.';
  if (ROLE_RANK[role] < ROLE_RANK[needs]) return 'This device is paired as an operator, so it can read these settings but not change them. Pair it again with an admin code: in the desktop app, Settings, Devices, pick the Admin role.';
  if (!live) return 'Offline — actions are unavailable until the server is reachable.';
  return null;
}

export const ROLE_SUMMARY: Record<DeviceRole, string> = {
  viewer: 'Can read everything. Cannot pause, resume or change tasks.',
  operator: 'Can pause and resume automation, and start, run now, pause, resume, retry, take over, follow up on, cancel and reprioritize tasks.',
  admin: 'Can do everything an operator can, delete tasks, and change repositories and rules. Devices are managed from the desktop app.',
};
