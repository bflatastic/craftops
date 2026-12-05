import { ApiRequestError } from '@craftops/api-client';
import type { TaskDetail } from '@craftops/contracts';
import { useCallback, useEffect, useState } from 'react';

import { selectLive } from './selectors';
import { errorMessage, getActive, useRealtime } from './session';

/**
 * A task with what only the server can tell (evidence, timeline, chat). Refetched when the server reports a newer
 * version of the task and when the connection comes back.
 */
export function useTaskDetail(id: string) {
  const live = useRealtime(selectLive);
  // the same object until this task changes, so other tasks' updates do not re-render the screen
  const snapshotTask = useRealtime((s) => s.snapshot?.tasks.find((t) => t.id === id) ?? null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      getActive()
        .client.api.task(id)
        .then(
          (next) => {
            // a slow answer must not replace a newer one
            setDetail((current) => (current && current.task.version > next.task.version ? current : next));
            setLoadError(null);
          },
          (err: unknown) => setLoadError(err instanceof ApiRequestError && err.status === 404 ? 'This task no longer exists on the server.' : errorMessage(err, 'Could not load the task.')),
        ),
    [id],
  );
  const version = snapshotTask?.version;
  useEffect(() => {
    if (live) void load();
  }, [live, version, load]);

  return { live, task: snapshotTask ?? detail?.task ?? null, detail, loadError, load };
}
