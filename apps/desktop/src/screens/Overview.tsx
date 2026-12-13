import { accepted } from '@craftops/api-client';
import { ACCOUNT_PROVIDERS, AI_ROLES, isTerminal, KIND_LABELS, madeHere, PRIORITY_LABELS, repoSlug, taskRef, WORK_LABELS, type AgentAccount, type AgentRole, type Repo, type Run, type Task } from '@craftops/contracts';
import { accountName, accountsByProvider, accountStatus, limitUsed, planName, STATE_GROUPS, STATE_META } from '@craftops/design-tokens';
import { CircleDashed, ListPlus, Pause, Play } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import { taskPath } from '../app/router';
import { useSession } from '../app/session';
import { SnapshotGate } from '../app/Shell';
import { useAccounts, useAction, useGate, useRecentEvents, useRepoMap, useRepoNames, useRepos, useRuns, useServer, useTasks, useUsageSummary } from '../app/store';
import { TaskLabel } from '../app/TaskLabel';
import { eventMessage, groupOf, NEEDS_YOU, needsYou, NOT_STARTED, pickableTasks, toggleSelection, upcomingTasks } from '../lib/tasks';
import { Badge, Button, Checkbox, cn, Elapsed, EmptyState, Menu, Meter, Money, Mono, Page, RelativeTime, Row, Rows, Section, StateIcon, StatusBadge, useMediaQuery } from '../ui';
import { SetupProblems } from './Checklist';
import { RepoList } from './Repositories';
import { useTaskActions } from './taskActions';

/** enough to see every blocker on a typical day while Queue and Spend stay on the first screen at 1280×800 */
const ATTENTION_SHOWN = 8;
const UPCOMING_SHOWN = 8;
/** what to start is chosen here from the top of the list; the whole list is one click away in Tasks */
const PICK_SHOWN = 8;
const NONE: ReadonlySet<string> = new Set();
const ACTIVITY_SHOWN = 10;
const LINK = 'rounded-sm text-accent-text hover:underline';
const TASK_LINK = 'flex min-w-0 flex-[3] items-center gap-1.5 rounded-sm hover:underline';

/* ───────────── where do I begin? ───────────── */

/** Nothing is enabled yet: the first page is where a repository is chosen. */
function GetStarted() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-1 border-b border-line px-4 py-4">
        <h2 className="text-lg font-semibold">Choose a repository</h2>
        <p className="max-w-[60rem] text-muted">Switch on the repositories CraftOps should work in. It then lists their open issues and pull requests on this page, and Find features lists what their roadmap documents still ask for. Nothing starts until you pick it.</p>
      </div>
      <SetupProblems />
      <RepoList />
    </div>
  );
}

const PickRow = memo(function PickRow({ task, checked, busy, gate, onToggle, onStart }: { task: Task; checked: boolean; busy: boolean; gate: string | null; onToggle: (id: string) => void; onStart: (task: Task) => void }) {
  const repo = useRepoNames().get(task.repoId);
  return (
    <Row>
      <Checkbox hideLabel label={`Select ${taskRef(task)}`} checked={checked} onChange={() => onToggle(task.id)} />
      <span className="w-16 shrink-0 text-muted">{KIND_LABELS[task.kind]}</span>
      <Link href={taskPath(task.id)} className={TASK_LINK}>
        {/* the column before it already says Feature: the number shown is the issue it answers, when there is one */}
        {(!madeHere(task) || task.closesIssue !== null) && <span className="shrink-0 text-muted">{task.closesIssue === null ? taskRef(task) : `#${task.closesIssue}`}</span>}
        <span className="truncate" title={task.title}>
          {task.title}
        </span>
      </Link>
      {/* as in the attention list: the title needs the width first */}
      <span className="max-w-32 shrink-0 truncate text-muted max-[1440px]:hidden">{repo}</span>
      <span className="w-14 shrink-0 text-right text-muted">{PRIORITY_LABELS[task.priority]}</span>
      <Button icon={<Play size={14} aria-hidden />} disabled={busy} disabledReason={gate} onClick={() => onStart(task)}>
        {/* the number is part of the accessible name, so the buttons differ */}
        Start<span className="sr-only"> {taskRef(task)}</span>
      </Button>
    </Row>
  );
});

/** Asks for a repository's planning documents to be read. What they still ask for comes back as features in the pick list. */
function FindFeatures({ repos }: { repos: readonly Repo[] }) {
  const { api } = useSession().client;
  const gate = useGate();
  const action = useAction();
  const find = (repo: Repo) => void action.run(repo.id, async () => accepted(await api.readRoadmap(repo.id)), `Reading the roadmap documents of ${repoSlug(repo)}`);
  const one = repos.length === 1 ? repos[0]! : null;
  const button = (
    <Button icon={<ListPlus size={14} aria-hidden />} pending={!!action.pending} disabledReason={gate} {...(one && { onClick: () => find(one) })}>
      Find features
    </Button>
  );
  return one ? button : <Menu align="end" trigger={button} items={repos.map((repo) => ({ id: repo.id, label: repoSlug(repo), onSelect: () => find(repo) }))} />;
}

/** What was found and waits for a go-ahead: issues and pull requests where the user picks the work, features everywhere. */
function PickWork({ tasks }: { tasks: readonly Task[] }) {
  const repos = useRepoMap();
  const paused = useServer()?.paused ?? false;
  const gate = useGate();
  const actions = useTaskActions();
  const waiting = useMemo(() => pickableTasks(tasks, repos), [tasks, repos]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const toggle = useCallback((id: string) => setSelected((prev) => toggleSelection(prev, [], id, null, false)), []);
  // the rows keep one handler while the action state changes around it
  const request = useRef(actions.request);
  request.current = actions.request;
  const start = useCallback((task: Task) => request.current([task], { action: 'start' }), []);

  const enabled = useMemo(() => [...repos.values()].filter((r) => r.enabled), [repos]);
  const picking = enabled.filter((r) => !r.autoStart);
  // the last reading of a roadmap: which documents it used, or that it is still going
  const roadmap = useMemo(() => tasks.reduce<Task | null>((last, t) => (t.kind === 'roadmap' && (!last || t.createdAt > last.createdAt) ? t : last), null), [tasks]);
  const roadmapNote = !roadmap ? null : roadmap.state === 'closed' ? roadmap.stateReason : isTerminal(roadmap.state) ? null : 'Reading the documents…';
  const shown = waiting.slice(0, PICK_SHOWN);
  // a task that was started meanwhile has left the list, and the selection with it
  const chosen = shown.filter((t) => selected.has(t.id));
  const looking = picking.find((r) => r.lastSyncedAt === null);
  return (
    <Section
      title="Pick what to work on"
      aside={
        <>
          {waiting.length > PICK_SHOWN && <Link href={`/tasks?status=${NOT_STARTED}`} className={LINK}>{`All ${waiting.length}`}</Link>}
          <FindFeatures repos={enabled} />
          {chosen.length > 0 && (
            <Button variant="primary" icon={<Play size={14} aria-hidden />} pending={actions.pending === 'start'} disabledReason={gate} onClick={() => actions.request(chosen, { action: 'start' })}>
              Start {chosen.length} selected
            </Button>
          )}
        </>
      }
    >
      {shown.length ? (
        <>
          <Rows label="Tasks waiting to be started">
            {shown.map((t) => (
              <PickRow key={t.id} task={t} checked={selected.has(t.id)} busy={!!actions.pending} gate={gate} onToggle={toggle} onStart={start} />
            ))}
          </Rows>
          <p className="pt-1.5 text-sm text-muted">
            {paused ? 'Automation is paused: what you start begins when you resume. ' : 'Nothing here runs or costs anything until you start it. '}
            {picking.length > 0 && (
              <>
                To have a repository take on every issue and pull request by itself, set its work to {WORK_LABELS.automatic} in{' '}
                <Link href="/repositories" className={LINK}>
                  Repositories
                </Link>
                .
              </>
            )}
          </p>
        </>
      ) : (
        <EmptyState
          title={
            looking
              ? `Looking for open issues and pull requests in ${repoSlug(looking)}…`
              : picking.length
                ? 'Nothing is waiting to be started. New issues and pull requests show up here, and Find features lists what a repository’s roadmap documents still ask for.'
                : 'Issues and pull requests start by themselves in your repositories. Find features lists what a repository’s roadmap documents still ask for, and you pick which to build.'
          }
        />
      )}
      {roadmap && roadmapNote && (
        <p className="pt-1.5 text-sm text-muted">
          <Link href={taskPath(roadmap.id)} className={LINK}>
            Roadmap of {repos.get(roadmap.repoId) ? repoSlug(repos.get(roadmap.repoId)!) : 'a repository'}
          </Link>
          : {roadmapNote}
        </p>
      )}
    </Section>
  );
}

/* ───────────── is it running? ───────────── */

function StatusLine() {
  const server = useServer();
  if (!server) return null;
  return (
    <section aria-label="Status" className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <span className="flex items-center gap-1.5 text-lg font-semibold">
        {server.paused ? <Pause size={16} aria-hidden className="text-warning" /> : <Play size={16} aria-hidden className="text-success" />}
        {server.paused ? 'Paused' : 'Running'}
      </span>
      {server.paused && server.pausedReason && <span className="text-muted">{server.pausedReason}</span>}
      <span className="text-muted">{server.mode === 'demo' ? 'Demo mode' : 'Live mode'}</span>
      <span className="text-muted">
        Up <Elapsed since={server.startedAt} />
      </span>
      <span className="text-muted">
        Policy v{server.policyVersion} · server {server.version}
      </span>
    </section>
  );
}

/* ───────────── what are agents doing? ───────────── */

const SlotRow = memo(function SlotRow({ slot, run }: { slot: number; run: Run | undefined }) {
  if (!run)
    return (
      <Row className="text-muted">
        <CircleDashed size={14} aria-hidden className="shrink-0 text-faint" />
        <span className="w-12 shrink-0">Slot {slot}</span>
        Idle
      </Row>
    );
  // two lines: who is working and for how long, then on what and its last step
  return (
    <li className="flex flex-col gap-0.5 py-1.5">
      <div className="flex items-center gap-3">
        <StateIcon state={run.stage} />
        <span className="w-12 shrink-0 text-muted">Slot {slot}</span>
        <span className="shrink-0 capitalize">{run.role}</span>
        <Mono className="min-w-0 flex-1 truncate text-muted">{run.model ?? run.provider}</Mono>
        <span className="shrink-0">
          <Elapsed since={run.startedAt} />
        </span>
      </div>
      <div className="flex items-center gap-3 pl-[26px]">
        <Link href={taskPath(run.taskId)} className="flex min-w-0 max-w-[55%] shrink-0 rounded-sm hover:underline">
          <TaskLabel taskId={run.taskId} />
        </Link>
        <span className="min-w-0 flex-1 break-words text-muted">{run.lastActivity ?? STATE_META[run.stage].description}</span>
      </div>
    </li>
  );
});

function AgentSlots() {
  const server = useServer();
  const runs = useRuns();
  const running = useMemo(() => runs.filter((r) => r.status === 'running'), [runs]);
  const ai = running.filter((r) => (AI_ROLES as readonly AgentRole[]).includes(r.role));
  const validation = running.filter((r) => r.role === 'validate');
  const limit = server?.slots.aiLimit ?? 0;
  // never hide a run: show every running agent even if the limit was just lowered
  const slots = Array.from({ length: Math.max(limit, ai.length) }, (_, i) => ai[i]);
  return (
    <Section
      title="Agents"
      aside={
        <Link href="/agents" className={LINK}>
          {ai.length} of {limit} slots in use
        </Link>
      }
    >
      <Rows label="Agent slots">
        {slots.map((run, i) => (
          <SlotRow key={run?.id ?? `idle-${i}`} slot={i + 1} run={run} />
        ))}
        <Row className="text-muted">
          <span className="min-w-0 flex-1 truncate">
            Validation (build and tests, no AI slot): {validation.length} of {server?.slots.validationLimit ?? 0} running
            {validation.length > 0 && ' — '}
            {validation.map((r) => (
              <Link key={r.id} href={taskPath(r.taskId)} className={cn(LINK, 'mr-2')}>
                <TaskLabel taskId={r.taskId} withTitle={false} />
              </Link>
            ))}
          </span>
        </Row>
      </Rows>
    </Section>
  );
}

/* ───────────── what needs me? ───────────── */

const AttentionRow = memo(function AttentionRow({ task }: { task: Task }) {
  const repo = useRepoNames().get(task.repoId);
  return (
    // two lines: what and where, then the cause in full — it is why the row is here
    <li className="grid grid-cols-[11rem_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 py-1.5">
      <StatusBadge state={task.state} />
      <span className="flex min-w-0 items-center gap-3">
        <Link href={taskPath(task.id)} className={TASK_LINK}>
          <span className="shrink-0 text-muted">{taskRef(task)}</span>
          <span className="truncate" title={task.title}>
            {task.title}
          </span>
        </Link>
        {/* the title needs the width first; the repository joins it when the window has room */}
        <span className="max-w-32 shrink-0 truncate text-muted max-[1440px]:hidden">{repo}</span>
      </span>
      <p className={cn('col-start-2 break-words', task.state === 'ready_for_merge' ? 'text-muted' : 'text-warning')}>{task.stateReason ?? STATE_META[task.state].description}</p>
    </li>
  );
});

function Attention({ tasks }: { tasks: readonly Task[] }) {
  // blocked and failed first: they stop work, while merge-ready work only waits
  const items = useMemo(
    () => tasks.filter(needsYou).sort((a, b) => Number(a.state === 'ready_for_merge') - Number(b.state === 'ready_for_merge') || a.priority - b.priority || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [tasks],
  );
  return (
    <Section title="Needs your attention" aside={items.length > 0 && <Link href={`/tasks?status=${NEEDS_YOU}`} className={LINK}>{`View all ${items.length}`}</Link>}>
      {items.length ? (
        <Rows label="Tasks that need you">
          {items.slice(0, ATTENTION_SHOWN).map((t) => (
            <AttentionRow key={t.id} task={t} />
          ))}
        </Rows>
      ) : (
        <EmptyState title="Nothing needs you right now. Blocked, failed and merge-ready work shows up here with its cause." />
      )}
    </Section>
  );
}

/* ───────────── queue ───────────── */

function Queue({ tasks }: { tasks: readonly Task[] }) {
  const counts = useMemo(() => {
    const byGroup = new Map<string, number>();
    for (const t of tasks) byGroup.set(groupOf(t.state), (byGroup.get(groupOf(t.state)) ?? 0) + 1);
    return byGroup;
  }, [tasks]);
  return (
    <Section
      title="Queue"
      aside={
        <Link href="/tasks" className={LINK}>
          {tasks.length} tasks
        </Link>
      }
    >
      <Rows label="Tasks by state group">
        {STATE_GROUPS.map((g) => (
          <Row key={g.id}>
            <Link href={`/tasks?status=${encodeURIComponent(`g:${g.id}`)}`} className="flex min-w-0 flex-1 items-center rounded-sm hover:underline">
              <span className="flex-1 truncate">{g.label}</span>
              <span className={cn('font-medium', !counts.get(g.id) && 'text-muted')}>{counts.get(g.id) ?? 0}</span>
            </Link>
          </Row>
        ))}
      </Rows>
    </Section>
  );
}

/* ───────────── what am I spending? ───────────── */

function Spend() {
  const usage = useUsageSummary();
  if (!usage) return null;
  const lines = [
    ['Today', usage.todayUsd, usage.dailyLimitUsd],
    ['This month', usage.monthUsd, usage.monthlyLimitUsd],
  ] as const;
  return (
    <Section
      title="Spend"
      aside={
        <Link href="/usage" className={LINK}>
          Usage
        </Link>
      }
    >
      <div className="flex flex-col gap-3 border-y border-line py-3">
        {lines.map(([label, value, limit]) => (
          <div key={label} className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <span>{label}</span>
              <span>
                <span className="font-medium">
                  <Money value={value} estimated={usage.estimated} />
                </span>
                <span className="text-muted">
                  {' '}
                  of <Money value={limit} />
                </span>
              </span>
            </div>
            <Meter label={`${label} spend against its limit`} value={value} max={limit} />
          </div>
        ))}
        <p className="text-sm text-muted">{usage.estimated ? 'Includes estimated cost: some runs were priced from a table because the provider did not report cost.' : 'Measured: every contributing run reported its cost.'}</p>
      </div>
    </Section>
  );
}

/* ───────────── how much of the plan is left? ───────────── */

const AccountUsage = memo(function AccountUsage({ account }: { account: AgentAccount }) {
  const status = accountStatus(account);
  const name = accountName(account);
  return (
    <div className="flex flex-col gap-3 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate">
          <span className="font-medium">{name}</span>
          {account.plan && <span className="text-muted"> · {planName(account.plan)}</span>}
        </span>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      {account.limits.map((limit) => (
        <div key={limit.label} className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <span>{limit.label}</span>
            <span className="text-muted">{limitUsed(limit)}</span>
          </div>
          <Meter label={`${limit.label}, ${name}`} value={limit.percent} max={100} text={limitUsed(limit)} />
        </div>
      ))}
      {account.detail ? <p className="text-sm text-muted">{account.detail}</p> : account.state === 'ready' && !account.limits.length && <p className="text-sm text-muted">{ACCOUNT_PROVIDERS[account.provider].label} reports no limits for this account right now.</p>}
    </div>
  );
});

function PlanUsage() {
  const accounts = useAccounts();
  const groups = useMemo(() => accountsByProvider(accounts), [accounts]);
  return groups.map((group) => (
    <Section
      key={group.provider}
      title={`${group.label} usage`}
      aside={
        <Link href="/settings" className={LINK}>
          Accounts
        </Link>
      }
    >
      <div className="flex flex-col divide-y divide-line border-y border-line">
        {group.accounts.map((account) => (
          <AccountUsage key={account.id} account={account} />
        ))}
      </div>
    </Section>
  ));
}

/* ───────────── upcoming + recent ───────────── */

const UpcomingRow = memo(function UpcomingRow({ task, position }: { task: Task; position: number }) {
  return (
    <Row>
      <span className="w-5 shrink-0 text-right text-muted">{position}</span>
      <StateIcon state={task.state} />
      <Link href={taskPath(task.id)} className={TASK_LINK}>
        <span className="shrink-0 text-muted">{taskRef(task)}</span>
        <span className="truncate" title={task.title}>
          {task.title}
        </span>
      </Link>
      {/* a waiting task always says why */}
      <span className="min-w-0 flex-[3] break-words text-muted">
        {STATE_META[task.state].label}
        {` — ${task.stateReason ?? STATE_META[task.state].description}`}
      </span>
      <span className="w-14 shrink-0 text-right text-muted">{PRIORITY_LABELS[task.priority]}</span>
    </Row>
  );
});

function Upcoming({ tasks }: { tasks: readonly Task[] }) {
  const repos = useRepoMap();
  const upcoming = useMemo(() => upcomingTasks(tasks, repos), [tasks, repos]);
  return (
    <Section title="Upcoming work" aside={upcoming.length > UPCOMING_SHOWN && <Link href="/tasks?status=g%3Abacklog" className={LINK}>{`All ${upcoming.length}`}</Link>}>
      {upcoming.length ? (
        <>
          <Rows label="Next tasks in dispatch order">
            {upcoming.slice(0, UPCOMING_SHOWN).map((t, i) => (
              <UpcomingRow key={t.id} task={t} position={i + 1} />
            ))}
          </Rows>
          <p className="pt-1.5 text-sm text-muted">Ordered by priority, then age. The scheduler also applies scope locks, dependencies and limits when it dispatches.</p>
        </>
      ) : (
        <EmptyState title="Nothing is lined up. Work you start, and eligible work in a repository set to Automatic, appears here." />
      )}
    </Section>
  );
}

const LEVEL_TONE = { info: 'text-muted', warn: 'text-warning', error: 'text-danger' } as const;

function RecentActivity() {
  const events = useRecentEvents();
  return (
    <Section
      title="Recent activity"
      aside={
        <Link href="/activity" className={LINK}>
          All activity
        </Link>
      }
    >
      {events.length ? (
        <Rows label="Recent activity">
          {events.slice(0, ACTIVITY_SHOWN).map((e) => (
            <Row key={e.id}>
              <span className="w-16 shrink-0 text-muted">
                <RelativeTime iso={e.ts} />
              </span>
              {e.level !== 'info' && <span className={cn('shrink-0 font-medium uppercase text-xs', LEVEL_TONE[e.level])}>{e.level}</span>}
              <span className="min-w-0 flex-1 break-words">{eventMessage(e)}</span>
              {e.taskId && (
                <Link href={taskPath(e.taskId)} className={cn(LINK, 'shrink-0')}>
                  <TaskLabel taskId={e.taskId} withTitle={false} />
                </Link>
              )}
            </Row>
          ))}
        </Rows>
      ) : (
        <EmptyState title="No activity yet." />
      )}
    </Section>
  );
}

/* ───────────── screen ───────────── */

const COLUMN = 'flex min-w-0 flex-col gap-8';

export const Overview = memo(function Overview() {
  return <SnapshotGate>{useRepos().some((r) => r.enabled) ? <Dashboard /> : <GetStarted />}</SnapshotGate>;
});

function Dashboard() {
  const tasks = useTasks();
  // the DOM order is the reading order in both layouts, so focus never jumps around the page
  const twoColumns = useMediaQuery('(min-width: 1200px)');
  const status = <StatusLine />;
  const pick = <PickWork tasks={tasks} />;
  const agents = <AgentSlots />;
  const attention = <Attention tasks={tasks} />;
  const queue = <Queue tasks={tasks} />;
  const spend = <Spend />;
  const plan = <PlanUsage />;
  const upcoming = <Upcoming tasks={tasks} />;
  const recent = <RecentActivity />;
  return twoColumns ? (
    <Page wide className="max-w-[92rem]">
      <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-x-12">
        <div className={COLUMN}>
          {status}
          {pick}
          {attention}
          {upcoming}
          {recent}
        </div>
        <div className={COLUMN}>
          {agents}
          {queue}
          {plan}
          {spend}
        </div>
      </div>
    </Page>
  ) : (
    <Page wide>
      {status}
      {pick}
      {agents}
      {attention}
      {queue}
      {plan}
      {spend}
      {upcoming}
      {recent}
    </Page>
  );
}
