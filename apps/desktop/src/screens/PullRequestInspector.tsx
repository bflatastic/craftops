import { isMergedPullRequest, KIND_LABELS, type Task, type TaskDetail } from '@craftops/contracts';
import { ChevronLeft, ChevronRight, ExternalLink, TriangleAlert, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { navigate, prTaskPath, useHashSearch } from '../app/router';
import { useQuery, useRepoNames } from '../app/store';
import { shortSha } from '../lib/format';
import { isCurrentReview } from '../lib/tasks';
import { Button, cn, DataState, IconButton, Mono, openLink, RelativeTime, StatusBadge, TabPanel, Tabs, type TabDef } from '../ui';
import { Changes, Checks, Review } from './TaskDetail';

type Tab = 'changes' | 'checks' | 'review';

/** An issue or feature's source URL may point to the issue or repository, even after its PR opens. */
export function githubUrl(task: Task, repo?: string) {
  if (task.prUrl) return task.prUrl;
  if (task.kind === 'pr_review' || !repo || task.prNumber === null) return task.url;
  return `https://github.com/${repo}/pull/${task.prNumber}`;
}

/** Keep historical results in the detail tabs. Only evidence for the exact head counts in the summary. */
function evidenceFor(detail: TaskDetail) {
  const { task, checks, findings, changedFiles } = detail;
  const head = task.headSha;
  const current = checks.filter((c) => c.sha === head);
  const open = findings.filter((f) => f.sha === head && f.status === 'open');
  const blocking = open.filter((f) => f.severity === 'blocking').length;
  const passed = current.filter((c) => c.status === 'passed').length;
  const required = current.filter((c) => c.required && c.status !== 'passed');
  const approved = isCurrentReview(task) && !detail.reviewStale && task.reviewVerdict === 'approve';
  const warnings: string[] = [];
  if (!head) warnings.push('Head unknown. Verify this pull request on GitHub.');
  else {
    if (task.validatedSha !== head) warnings.push(task.validatedSha ? `Stale validation at ${shortSha(task.validatedSha)}.` : 'No validation for this head.');
    if (!isCurrentReview(task)) warnings.push(task.reviewedSha && task.reviewedSha !== head ? `Stale review at ${shortSha(task.reviewedSha)}.` : 'No review for this head.');
    else if (task.reviewVerdict !== 'approve') warnings.push(task.reviewVerdict === 'needs_human' ? 'Needs human review.' : 'Changes requested.');
    if (!current.length) warnings.push('No checks recorded for this head.');
    else if (required.length) warnings.push(`Required checks need attention (${required.slice(0, 3).map((c) => c.name).join(', ')}${required.length > 3 ? '…' : ''}).`);
    else if (passed < current.length) warnings.push('Some checks failed, are pending or were skipped.');
    if (blocking) warnings.push(`${blocking} open blocking ${blocking === 1 ? 'finding' : 'findings'}.`);
  }
  const tabs: TabDef<Tab>[] = [
    { id: 'changes', label: 'Changes', count: changedFiles.length },
    { id: 'checks', label: 'Checks', count: current.length },
    { id: 'review', label: 'Review', count: open.length },
  ];
  const first: Tab = required.length ? 'checks' : blocking || (task.reviewVerdict && !approved) ? 'review' : 'changes';
  return { detail, tabs, first, warnings, approved, passed, total: current.length, open: open.length };
}

interface InspectorProps {
  rows: readonly Task[];
  index: number;
  onClose: () => void;
  onMove: (index: number) => void;
}

const focusPane = (pane: HTMLElement | null) => pane?.focus({ preventScroll: true });

export function PullRequestInspector({ rows, index, onClose, onMove }: InspectorProps) {
  const task = rows[index];
  const search = useHashSearch();
  const id = task?.id ?? null;
  const repoNames = useRepoNames();
  const query = useQuery((api) => api.task(id!), [task?.version], id);
  const [picked, setPicked] = useState<Tab | null>(null);
  // During a same-task refresh, never pair a new head or state with the previous diff and verdict.
  const data = query.data;
  const detail = data && data.task.id === id && data.task.version === task?.version && data.task.headSha === task.headSha ? data : undefined;
  const evidence = useMemo(() => detail && evidenceFor(detail), [detail]);
  if (!task) return null;
  const repo = repoNames.get(task.repoId);
  // A PR can merge while its task is still in review. Keep its original task state for actions.
  const merged = isMergedPullRequest(task);
  const previous = index > 0;
  const next = index + 1 < rows.length;
  const error = query.error ?? (data && !detail && !query.loading ? 'Pull request details have changed. Refresh the evidence.' : null);
  return (
    <aside
      aria-label="Pull request inspector"
      tabIndex={-1}
      ref={focusPane}
      className="flex min-h-0 w-[clamp(var(--co-layout-detail-pane-width),44%,48rem)] min-w-0 shrink-0 animate-in flex-col border-l border-line outline-none max-[1279px]:w-auto max-[1279px]:flex-1 max-[1279px]:border-l-0"
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === 'Escape') onClose();
        else if (event.key === 'j' || event.key === 'k') {
          // A focused diff or check can unmount as soon as we move.
          focusPane(event.currentTarget);
          onMove(index + (event.key === 'j' ? 1 : -1));
        } else return;
        event.preventDefault();
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-2 py-1.5">
        <IconButton label="Previous pull request" keys="k" disabled={!previous} onClick={() => onMove(index - 1)}><ChevronLeft size={16} aria-hidden /></IconButton>
        <span className="text-muted tabular-nums">{index + 1} of {rows.length}</span>
        <IconButton label="Next pull request" keys="j" disabled={!next} onClick={() => onMove(index + 1)}><ChevronRight size={16} aria-hidden /></IconButton>
        <Button variant="ghost" className="ml-auto" onClick={() => navigate(prTaskPath(task.id, search))}>Open task</Button>
        <Button variant="primary" icon={<ExternalLink size={14} aria-hidden />} onClick={() => openLink(githubUrl(task, repo))}>Open on GitHub</Button>
        <IconButton label="Close inspector" keys="Esc" onClick={onClose}><X size={15} aria-hidden /></IconButton>
      </div>
      <header key={id} className="flex max-h-[44%] shrink-0 flex-col gap-2 overflow-y-auto border-b border-line px-4 py-3">
        <h2 aria-live="polite" className="break-words text-md font-semibold">
          <span className="font-normal text-muted">{repo ?? task.repoId} #{task.prNumber ?? task.number}</span> {task.title}
        </h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
          <span className="inline-flex items-center gap-1">
            <StatusBadge state={merged ? 'completed' : task.state} className="text-fg" />
            {merged && task.finishedAt && <RelativeTime iso={task.finishedAt} />}
          </span>
          <span>{task.kind === 'pr_review' ? task.contributorOwned ? 'Community' : 'Yours' : KIND_LABELS[task.kind]}</span>
          {task.author && <span>@{task.author}</span>}
        </div>
        {task.stateReason && <p className={cn('break-words', task.state === 'blocked' || task.state === 'failed' ? 'text-warning' : 'text-muted')}>{task.stateReason}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span title={task.headSha ?? undefined}>Head <Mono>{shortSha(task.headSha)}</Mono></span>
          {evidence && task.headSha && (
            <>
              {evidence.approved && <span>Approved</span>}
              {evidence.total > 0 && <span>{evidence.passed}/{evidence.total} checks passed</span>}
              <span>{evidence.open} open {evidence.open === 1 ? 'finding' : 'findings'}</span>
            </>
          )}
        </div>
        {!merged && !!evidence?.warnings.length && (
          <p role="status" className="flex items-start gap-1.5 text-warning">
            <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{evidence.warnings.join(' ')}</span>
          </p>
        )}
      </header>
      <DataState query={{ ...query, data: evidence, error }}>
        {({ detail, tabs, first }) => (
          <Tabs key={id} tabs={tabs} value={picked ?? first} onChange={setPicked} className="flex-1">
            <TabPanel value="changes"><Changes detail={detail} /></TabPanel>
            <TabPanel value="checks" className="flex flex-col"><Checks task={task} detail={detail} /></TabPanel>
            <TabPanel value="review" className="flex flex-col"><Review task={task} detail={detail} /></TabPanel>
          </Tabs>
        )}
      </DataState>
    </aside>
  );
}
