import { DELETE_NOTE, FOLLOW_UP_NOTE, PRIORITY_LABELS, SKIP_CI_NOTE, TAKE_OVER_NOTE, canFollowUp, taskRef, type ActionResult, type Finding, type Task, type TaskAction } from '@craftops/contracts';
import { Check, ChevronDown, CornerDownRight, Pause, Play, RotateCcw, SkipForward, Trash2, Wrench, X, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSession } from '../app/session';
import { errorMessage, useGate, useRepoMap } from '../app/store';
import { ACTION_LABEL, legalActions, legalTargets, summarizeResults, type TaskActionName } from '../lib/tasks';
import { Button, cn, ConfirmDialog, Menu, toast, type MenuItemDef } from '../ui';

/** the bulk endpoint accepts at most this many ids per request */
const BULK_LIMIT = 200;

export interface ActionOutcome {
  text: string;
  failures: string[];
}

/** The actions that ask first, what each one costs, and whether it throws work away (`danger`). `for`: the label already has its object ("Skip CI for #12"). */
const CONFIRMED = {
  cancel: { note: 'Any running agent is stopped and the work will not be picked up again. A cancelled task cannot be resumed. Nothing already on GitHub is changed.', danger: true, for: false },
  delete: { note: DELETE_NOTE, danger: true, for: false },
  skip_ci: { note: SKIP_CI_NOTE, danger: false, for: true },
  take_over: { note: TAKE_OVER_NOTE, danger: false, for: false },
  follow_up: { note: FOLLOW_UP_NOTE, danger: false, for: false },
} as const;
type Confirmed = keyof typeof CONFIRMED;
const asksFirst = (action: TaskActionName): action is Confirmed => action in CONFIRMED;
const isDanger = (action: TaskActionName) => asksFirst(action) && CONFIRMED[action].danger;

/**
 * Task actions for one task or a selection, shared by the detail pane, the bulk bar and the row context menu.
 * Only legal targets are sent, the actions in `CONFIRMED` always ask first, and the outcome is reported per task from the server's answer.
 */
export function useTaskActions(onDeleted?: (ids: string[]) => void) {
  const { api } = useSession().client;
  const [pending, setPending] = useState<TaskActionName | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const [asking, setAsking] = useState<{ action: Confirmed; tasks: Task[] } | null>(null);
  // deleting also removes what the task cost, which the budgets are checked against
  const deleteGate = useGate('admin');
  // whether a task can be started depends on its repository's work setting
  const repos = useRepoMap();

  const execute = async (tasks: readonly Task[], action: TaskAction) => {
    const targets = legalTargets(tasks, action.action, repos);
    if (!targets.length) return;
    setPending(action.action);
    setOutcome(null);
    try {
      const results: ActionResult[] = [];
      if (targets.length === 1) results.push(await api.taskAction(targets[0]!.id, action));
      else for (let i = 0; i < targets.length; i += BULK_LIMIT) results.push(...(await api.bulkAction(targets.slice(i, i + BULK_LIMIT).map((t) => t.id), action)));
      const summary = summarizeResults(action.action, results, targets);
      setOutcome(summary);
      if (summary.ok) toast.success(targets.length === 1 ? `${taskRef(targets[0]!)} ${summary.text.replace(/^1 /, '')}` : summary.text);
      if (summary.failures.length) toast.error(`${summary.failures.length} failed`, summary.failures[0]);
      // a pane that shows a deleted task has nothing left to show
      if (action.action === 'delete') onDeleted?.(results.filter((result) => result.ok).map((result) => result.taskId));
    } catch (err) {
      const message = errorMessage(err);
      setOutcome({ text: `${ACTION_LABEL[action.action]} failed`, failures: [message] });
      toast.error(`${ACTION_LABEL[action.action]} failed`, message);
    } finally {
      setPending(null);
    }
  };

  const targets = asking ? legalTargets(asking.tasks, asking.action, repos) : [];
  const ask = asking ? CONFIRMED[asking.action] : null;
  // "Cancel task #12", "Cancel 3 tasks", "Take over task #12", "Follow up on task #12", "Skip CI for #12", "Skip CI for 3 tasks"
  const verb = asking ? ACTION_LABEL[asking.action] : '';
  const one = targets.length === 1;
  const phrase = `${verb} ${ask?.for ? 'for ' : one ? 'task ' : ''}${one ? taskRef(targets[0]!) : `${targets.length} tasks`}`;
  return {
    pending,
    outcome,
    deleteGate,
    repos,
    clearOutcome: () => setOutcome(null),
    /** the consequential actions go through the confirmation dialog; everything else runs at once */
    request: (tasks: readonly Task[], action: TaskAction) => (asksFirst(action.action) ? setAsking({ action: action.action, tasks: [...tasks] }) : void execute(tasks, action)),
    /** render once next to the controls */
    dialog: (
      <ConfirmDialog
        open={!!asking}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`${phrase}?`}
        description={ask?.note ?? ''}
        confirmLabel={!one ? phrase : ask?.for ? verb : `${verb} task`}
        danger={ask?.danger}
        onConfirm={() => (asking ? execute(asking.tasks, { action: asking.action }) : undefined)}
      />
    ),
  };
}

export type TaskActions = ReturnType<typeof useTaskActions>;

const BUTTON_ACTIONS = ['start', 'run_now', 'approve', 'pause', 'resume', 'retry', 'take_over', 'skip_ci', 'cancel', 'delete'] as const;
const ICON: Record<(typeof BUTTON_ACTIONS)[number], ReactNode> = {
  start: <Play size={14} aria-hidden />,
  run_now: <Zap size={14} aria-hidden />,
  approve: <Check size={14} aria-hidden />,
  pause: <Pause size={14} aria-hidden />,
  resume: <Play size={14} aria-hidden />,
  retry: <RotateCcw size={14} aria-hidden />,
  take_over: <Wrench size={14} aria-hidden />,
  skip_ci: <SkipForward size={14} aria-hidden />,
  cancel: <X size={14} aria-hidden />,
  delete: <Trash2 size={14} aria-hidden />,
};

const priorityItems = (tasks: readonly Task[], actions: TaskActions): MenuItemDef[] =>
  PRIORITY_LABELS.map((label, priority) => ({
    id: `priority-${priority}`,
    label,
    checked: tasks.length === 1 && tasks[0]!.priority === priority,
    onSelect: () => actions.request(tasks, { action: 'reprioritize', priority }),
  }));

/**
 * Buttons for exactly the actions that are legal for `tasks`; a partial count is shown when not every task qualifies.
 * `findings`: those of the one task shown, where they are loaded. What its review left open can then be followed up.
 */
export function TaskActionButtons({ tasks, actions, findings }: { tasks: readonly Task[]; actions: TaskActions; findings?: readonly Finding[] }) {
  const gate = useGate();
  const legal = legalActions(tasks, actions.repos);
  const single = tasks.length === 1 ? tasks[0]! : null;
  return (
    <>
      {BUTTON_ACTIONS.filter((a) => legal.includes(a)).map((a) => {
        const count = legalTargets(tasks, a, actions.repos).length;
        return (
          <Button key={a} variant={a === 'start' || a === 'approve' ? 'primary' : isDanger(a) ? 'danger' : 'secondary'} icon={ICON[a]} pending={actions.pending === a} disabled={!!actions.pending} disabledReason={a === 'delete' ? actions.deleteGate : gate} onClick={() => actions.request(tasks, { action: a })}>
            {ACTION_LABEL[a]}
            {count < tasks.length && ` (${count} of ${tasks.length})`}
          </Button>
        );
      })}
      {single && findings && canFollowUp(single, findings) && (
        <Button icon={<CornerDownRight size={14} aria-hidden />} pending={actions.pending === 'follow_up'} disabled={!!actions.pending} disabledReason={gate} onClick={() => actions.request([single], { action: 'follow_up' })}>
          Follow up
        </Button>
      )}
      {legal.includes('reprioritize') && (
        <Menu
          trigger={
            <Button pending={actions.pending === 'reprioritize'} disabled={!!actions.pending} disabledReason={gate}>
              {single ? `Priority: ${PRIORITY_LABELS[single.priority]}` : 'Set priority'}
              <ChevronDown size={14} aria-hidden className="text-faint" />
            </Button>
          }
          items={priorityItems(tasks, actions)}
        />
      )}
    </>
  );
}

/** The same actions as menu items, for the row context menu. */
export function taskMenuItems(task: Task, actions: TaskActions, gate: string | null): MenuItemDef[] {
  const legal = legalActions([task], actions.repos);
  // a disabled item always says why
  const reason = gate ?? (actions.pending ? 'Another action is still in progress' : null);
  const blocked = { disabled: !!reason, reason };
  const blockedFor = (a: TaskActionName) => (a === 'delete' && !reason && actions.deleteGate ? { disabled: true, reason: actions.deleteGate } : blocked);
  const items: MenuItemDef[] = BUTTON_ACTIONS.filter((a) => legal.includes(a)).map((a) => ({ id: a, label: ACTION_LABEL[a], icon: ICON[a], danger: isDanger(a), ...blockedFor(a), onSelect: () => actions.request([task], { action: a }) }));
  if (legal.includes('reprioritize')) items.push('separator', ...priorityItems([task], actions).map((item) => (item === 'separator' ? item : { ...item, label: `Priority: ${item.label}`, ...blocked })));
  return items;
}

/** Per-task result of the last action, next to the controls and announced politely. */
export function ActionOutcomeLine({ outcome, className }: { outcome: ActionOutcome | null; className?: string }) {
  return (
    <div aria-live="polite" className={cn('min-w-0', className)}>
      {outcome && (
        <>
          <span className={outcome.failures.length ? 'text-danger' : 'text-muted'}>{outcome.text}</span>
          {outcome.failures.length > 0 && (
            <ul className="text-danger">
              {outcome.failures.map((f) => (
                <li key={f} className="break-words">
                  {f}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
