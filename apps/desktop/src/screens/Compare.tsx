import { accepted } from '@craftops/api-client';
import { canStartParity, isTerminal, latestComparison, parityBacklog, parityDraft, parityInput, paritySummary, ReferenceApp, repoSlug, verifyParity, type ParitySettings, type Policy, type Repo, type Task } from '@craftops/contracts';
import { ArrowLeft, ArrowRight, Globe } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { navigate, taskPath, useHashSearch } from '../app/router';
import { useSession } from '../app/session';
import { SnapshotGate } from '../app/Shell';
import { useAction, useGate, useQuery, useRepos, useRunningTasks, useServer, useTasks } from '../app/store';
import { ActionError, Badge, Button, EmptyState, Meter, Page, RelativeTime, Rows, Section, Select, StatusBadge, Switch, TextField } from '../ui';

const LINK = 'inline-flex items-center gap-1 rounded-sm text-accent-text hover:underline';

function ComparisonForm({ repo, history, tasks, running }: { repo: Repo; history: Task[]; tasks: Task[]; running?: ReadonlySet<string> }) {
  const { api } = useSession().client;
  const gate = useGate();
  const admin = useGate('admin');
  const server = useServer();
  const action = useAction();
  const policy = useQuery((api) => api.policy(repo.id), [repo.id]);
  const rules = policy.data?.effective as Policy | undefined;
  const web = rules?.web?.access;
  const model = rules?.models?.plan?.model;
  const [draft, setDraft] = useState(() => parityDraft(repo, latestComparison(history, repo.id)));
  const edit = (patch: Partial<typeof draft>) => setDraft((saved) => ({ ...saved, ...patch }));
  const { product, focus, repeat } = draft;
  const input = ReferenceApp.safeParse({ product, focus });
  const settings = parityInput(repo, draft);
  const saved = repo.parity;
  const backlog = useMemo(() => saved ? parityBacklog(tasks, repo.id, saved.product, saved.focus) : [], [tasks, repo.id, saved?.product, saved?.focus]);
  const summary = paritySummary(repo, history, backlog.length, !!server?.paused, running);
  const current = history.find((t) => !isTerminal(t.state));
  const busy = !!action.pending;
  const blocked = (repeat ? admin : gate) ?? (server?.mode === 'demo' ? 'Demo agents cannot search the web. Connect a live server to compare apps.'
    : !repeat && current ? 'A roadmap task is already in progress for this repository.'
    : web === false ? 'Web access is off for this repository.' : null);
  const error = !input.success ? input.error.issues[0]?.message : repeat && !settings.success ? 'Choose a whole number from 10 to 500.' : null;
  const save = async (parity: ParitySettings | null) => {
    if (admin || busy) return;
    await action.run('settings', async () => verifyParity(await api.patchRepo(repo.id, { parity }), parity),
      parity ? 'Continuous discovery saved' : 'Continuous discovery stopped. Existing proposals are unchanged.');
  };
  const start = async () => {
    if (blocked || !input.success || busy) return;
    if (repeat) return settings.success ? save(settings.data) : undefined;
    const result = await action.run('compare', async () => accepted(await api.compareReference(repo.id, input.data)));
    if (result) navigate(taskPath(result.taskId, 'view=tree&kind=roadmap&done=1'));
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void start(); }}>
      {saved && summary && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-raised/40 p-3">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium">{summary.label}</span>
            <Button variant="ghost" onClick={() => void save(null)} disabledReason={admin} disabled={busy}>Stop discovery</Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link href={`/tasks?view=tree&kind=feature&backlog=1&repo=${encodeURIComponent(repo.id)}`} className={LINK}>Feature backlog <ArrowRight size={13} aria-hidden /></Link>
            <span className="tabular-nums">{backlog.length} / {saved.target} open gaps</span>
          </div>
          <Meter label="Open gaps" value={backlog.length} max={saved.target} text={`${backlog.length} of ${saved.target}`} budget={false} />
          <span className="text-muted">{summary.detail}</span>
          {!!repo.parityStatus?.areas?.length && (
            <details className="text-sm text-muted">
              <summary className="cursor-pointer hover:text-fg">Pass {repo.parityStatus.round} · {repo.parityStatus.areas.length} mapped areas</summary>
              <ol className="mt-2 grid list-inside list-decimal gap-1">{repo.parityStatus.areas.map((area) => <li key={area}>{area}</li>)}</ol>
            </details>
          )}
          <div className="flex flex-wrap items-center gap-x-3 text-sm text-muted">
            {summary.task && <Link href={taskPath(summary.task.id)} className={LINK}>Open scan</Link>}
            {summary.nextAt && <span>Next check after {new Date(summary.nextAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>}
          </div>
        </div>
      )}
      <TextField label="Reference app" placeholder="Product name and optional version" maxLength={100} value={product} onChange={(product) => edit({ product })} disabled={busy} />
      <TextField label="Focus (optional)" placeholder="For example, SVG export and layer controls" maxLength={180} value={focus} onChange={(focus) => edit({ focus })} disabled={busy}
        description="Use public search terms. Leave blank to explore the whole product." />
      <div className="flex flex-col gap-3 border-t border-line pt-3">
        <Switch label="Keep finding gaps" checked={repeat} onChange={(repeat) => edit({ repeat })} disabled={busy} />
        <p className="text-muted">{model ? `${model} · ` : ''}Read-only research checks public sources against code, tests and open work. {repeat ? 'Each pass explores another area and uses the repository budget. Up to 24 passes a day.' : 'A single scan proposes features for you to review.'}</p>
        {repeat && <>
          <TextField label="Open gap target" type="number" min={10} max={500} narrow value={draft.target} disabled={busy} onChange={(target) => edit({ target })} description="10–500 proposals and active features. Scans pause at the target and resume as work leaves the backlog." />
          <Switch label="Start new proposals automatically" checked={canStartParity(repo) && draft.autoStart} onChange={(autoStart) => edit({ autoStart })} disabled={busy || !canStartParity(repo)} />
          <p className="text-muted">{!canStartParity(repo) ? 'Automatic starts require Automatic work and Draft PRs in Repositories.' : draft.autoStart ? 'Future proposals enter the low-priority queue and follow the usual review and merge rules.' : 'You choose which features to start.'}</p>
        </>}
        {!repeat && saved && <p className="text-muted">A one-time scan leaves continuous discovery running. Use Stop discovery to end it.</p>}
        {server?.paused && <p className="text-warning">Automation is paused. Research will wait until you resume it.</p>}
      </div>
      {blocked && <p className="text-muted">{blocked} {web === false && <Link href="/rules" className={LINK}>Open Rules</Link>} {current && <Link href={taskPath(current.id)} className={LINK}>Open task</Link>}</p>}
      <ActionError error={action.error} />
      <Button className="self-start" type="submit" icon={<Globe size={14} aria-hidden />} variant="primary" pending={busy} disabledReason={blocked ?? error}>{repeat ? saved ? 'Save discovery settings' : 'Start continuous discovery' : 'Start comparison'}</Button>
    </form>
  );
}

function scanDetail(task: Task, active: boolean) {
  if (active) return task.brief ? 'Comparing public sources with the code' : 'Reading the roadmap documents';
  return task.stateReason ?? task.brief?.split('\n')[1] ?? 'Roadmap';
}

function ComparisonBody() {
  const repos = useRepos();
  const tasks = useTasks();
  const running = useRunningTasks(true);
  const search = useHashSearch();
  const options = useMemo(() => repos.filter((r) => r.enabled).map((r) => ({ value: r.id, label: r.parity ? `${repoSlug(r)} · ${r.parity.product}` : repoSlug(r) })).sort((a, b) => a.label.localeCompare(b.label)), [repos]);
  const [picked, setPicked] = useState(() => new URLSearchParams(search).get('repo'));
  const repoId = options.find((r) => r.value === picked)?.value ?? repos.find((r) => r.enabled && r.parity)?.id ?? (options.length === 1 ? options[0]!.value : '');
  const repo = repos.find((r) => r.id === repoId);
  const history = useMemo(() => tasks.filter((t) => t.kind === 'roadmap' && !t.planRequest && (!repoId || t.repoId === repoId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [tasks, repoId]);

  return (
    <Page wide className="max-w-[74rem] gap-5">
      <Link href="/repositories" className={LINK + ' self-start'}><ArrowLeft size={14} aria-hidden /> Repositories</Link>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-12 max-[960px]:grid-cols-1">
        <Section title="Compare reference app">
          <div className="flex flex-col gap-4 pt-2">
            {options.length ? <Select searchable label="Repository" options={options} value={repoId} onChange={setPicked} /> : <p className="text-muted">Enable a repository before running a comparison.</p>}
            {repo ? <ComparisonForm key={repo.id + JSON.stringify(repo.parity)} repo={repo} history={history} tasks={tasks} running={running} /> : options.length > 0 && <p className="text-muted">Choose the repository you want to compare.</p>}
          </div>
        </Section>
        <Section title="Recent roadmap work" aside={<Link className={LINK} href={`/tasks?view=tree&kind=roadmap&done=1${repoId ? `&repo=${encodeURIComponent(repoId)}` : ''}`}>All roadmap tasks <ArrowRight size={14} aria-hidden /></Link>}>
          {history.length ? (
            <Rows label="Recent roadmap work">
              {history.slice(0, 10).map((task) => {
                const active = !!running?.has(task.id);
                return (
                  <li key={task.id}>
                    <Link className="flex flex-col gap-1 rounded-sm py-2 hover:bg-raised" href={taskPath(task.id, 'view=tree&kind=roadmap&done=1')}>
                      <span className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>{active ? <Badge tone="accent">Researching</Badge> : <StatusBadge state={task.state} />}</span>
                      <span className="flex items-center gap-2 text-sm text-muted">
                        <span className="min-w-0 flex-1 truncate">{repoId ? '' : `${task.repoId} · `}{scanDetail(task, active)}</span>
                        <RelativeTime iso={task.updatedAt} />
                      </span>
                    </Link>
                  </li>
                );
              })}
            </Rows>
          ) : <EmptyState title="Comparisons and roadmap scans will appear here." />}
        </Section>
      </div>
    </Page>
  );
}

export function Compare() {
  return <SnapshotGate><ComparisonBody /></SnapshotGate>;
}
