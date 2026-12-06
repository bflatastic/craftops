import { taskRef } from '@craftops/contracts';
import { memo } from 'react';
import { useTask } from './store';

/** `#number title` (or `Feature 2 title`) for a task id, read from the snapshot. Falls back to the raw id for a task the snapshot no longer holds. */
export const TaskLabel = memo(function TaskLabel({ taskId, withTitle = true }: { taskId: string; withTitle?: boolean }) {
  const task = useTask(taskId);
  if (!task) return <span className="truncate font-mono text-sm">{taskId}</span>;
  return (
    <span className="truncate">
      {taskRef(task)}
      {withTitle && ` ${task.title}`}
    </span>
  );
});
