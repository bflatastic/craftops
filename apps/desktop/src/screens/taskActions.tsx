import { PRIORITY_LABELS, type ActionResult, type Task, type TaskAction } from '@craftops/contracts';
import { ChevronDown, Pause, Play, RotateCcw, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSession } from '../app/session';
import { errorMessage, useGate } from '../app/store';
import { ACTION_LABEL, legalActions, legalTargets, summarizeResults, type TaskActionName } from '../lib/tasks';
import { Button, cn, ConfirmDialog, Menu, toast, type MenuItemDef } from '../ui';

/** the bulk endpoint accepts at most this many ids per request */
const BULK_LIMIT = 200;

export interface ActionOutcome {
  text: string;
  failures: string[];
}

/**
 * Task actions for one task or a selection, shared by the detail pane, the bulk bar and the row context menu.
 * Only legal targets are sent, cancel always asks first, and the outcome is reported per task from the server's answer.
 */
export function useTaskActions() {
  const { api } = useSession().client;
  const [pending, setPending] = useState<TaskActionName | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const [toCancel, setToCancel] = useState<Task[] | null>(null);

  const execute = async (tasks: readonly Task[], action: TaskAction) => {
    const targets = legalTargets(tasks, action.action);
    if (!targets.length) return;
    setPending(action.action);
    setOutcome(null);
    try {
      const results: ActionResult[] = [];
      if (targets.length === 1) results.push(await api.taskAction(targets[0]!.id, action));
      else for (let i = 0; i < targets.length; i += BULK_LIMIT) results.push(...(await api.bulkAction(targets.slice(i, i + BULK_LIMIT).map((t) => t.id), action)));
      const summary = summarizeResults(action.action, results, targets);
      setOutcome(summary);
      if (summary.ok) toast.success(targets.length === 1 ? `#${targets[0]!.number} ${summary.text.replace(/^1 /, '')}` : summary.text);
      if (summary.failures.length) toast.error(`${summary.failures.length} failed`, summary.failures[0]);
    } catch (err) {
      const message = errorMessage(err);
      setOutcome({ text: `${ACTION_LABEL[action.action]} failed`, failures: [message] });
      toast.error(`${ACTION_LABEL[action.action]} failed`, message);
    } finally {
      setPending(null);
    }
  };

  const cancelCount = toCancel ? legalTargets(toCancel, 'cancel').length : 0;
  return {
    pending,
    outcome,
    clearOutcome: () => setOutcome(null),
    /** cancel is consequential and goes through the confirmation dialog; everything else runs at once */
    request: (tasks: readonly Task[], action: TaskAction) => (action.action === 'cancel' ? setToCancel([...tasks]) : void execute(tasks, action)),
    /** render once next to the controls */
    dialog: (
      <ConfirmDialog
        open={!!toCancel}
        onOpenChange={(open) => !open && setToCancel(null)}
        title={cancelCount === 1 ? `Cancel task #${legalTargets(toCancel ?? [], 'cancel')[0]?.number}?` : `Cancel ${cancelCount} tasks?`}
        description="Any running agent is stopped and the work will not be picked up again. A cancelled task cannot be resumed. Nothing already on GitHub is changed."
        confirmLabel={cancelCount === 1 ? 'Cancel task' : `Cancel ${cancelCount} tasks`}
        danger
        onConfirm={() => execute(toCancel ?? [], { action: 'cancel' })}
      />
    ),
  };
}

export type TaskActions = ReturnType<typeof useTaskActions>;

const ICON: Record<'pause' | 'resume' | 'retry' | 'cancel', ReactNode> = {
  pause: <Pause size={14} aria-hidden />,
  resume: <Play size={14} aria-hidden />,
  retry: <RotateCcw size={14} aria-hidden />,
  cancel: <X size={14} aria-hidden />,
};
const BUTTON_ACTIONS = ['pause', 'resume', 'retry', 'cancel'] as const;

const priorityItems = (tasks: readonly Task[], actions: TaskActions): MenuItemDef[] =>
  PRIORITY_LABELS.map((label, priority) => ({
    id: `priority-${priority}`,
    label,
    checked: tasks.length === 1 && tasks[0]!.priority === priority,
    onSelect: () => actions.request(tasks, { action: 'reprioritize', priority }),
  }));

/** Buttons for exactly the actions that are legal for `tasks`; a partial count is shown when not every task qualifies. */
export function TaskActionButtons({ tasks, actions }: { tasks: readonly Task[]; actions: TaskActions }) {
  const gate = useGate();
  const legal = legalActions(tasks);
  const single = tasks.length === 1 ? tasks[0]! : null;
  return (
    <>
      {BUTTON_ACTIONS.filter((a) => legal.includes(a)).map((a) => {
        const count = legalTargets(tasks, a).length;
        return (
          <Button key={a} variant={a === 'cancel' ? 'danger' : 'secondary'} icon={ICON[a]} pending={actions.pending === a} disabled={!!actions.pending} disabledReason={gate} onClick={() => actions.request(tasks, { action: a })}>
            {ACTION_LABEL[a]}
            {count < tasks.length && ` (${count} of ${tasks.length})`}
          </Button>
        );
      })}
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
  const legal = legalActions([task]);
  // a disabled item always says why
  const reason = gate ?? (actions.pending ? 'Another action is still in progress' : null);
  const blocked = { disabled: !!reason, reason };
  const items: MenuItemDef[] = BUTTON_ACTIONS.filter((a) => legal.includes(a)).map((a) => ({ id: a, label: ACTION_LABEL[a], icon: ICON[a], danger: a === 'cancel', ...blocked, onSelect: () => actions.request([task], { action: a }) }));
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
