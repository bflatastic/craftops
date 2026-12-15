import { PRIORITY_LABELS, REPO_LIMITS, REPO_MODE_LABELS, WORK_LABELS, ParitySettings, automaticNote, canStartParity, enableNote, grantsMore, parityDraft, repoGrants, verifyParity, type Policy, type Repo, type RepoPatch } from '@craftops/contracts';
import { CircleAlert, CircleCheck, CircleHelp, CircleX, Globe, RefreshCw } from 'lucide-react';
import { createContext, memo, use, useDeferredValue, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { COMPARE_PATH, TREE_PATH } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useSession } from '../app/session';
import { useAction, useGate, useQuery, useRealtime, useRepos, useTasks } from '../app/store';
import { wordMatcher } from '../lib/fuzzy';
import { hasHealthIssue } from '../lib/repositories';
import { ActionError, Badge, Button, cn, ConfirmDialog, EmptyState, RelativeTime, SearchInput, Select, Switch, TextField, toast, VirtualTable, type Column, type SelectOption } from '../ui';

const MODE_OPTIONS: ReadonlyArray<SelectOption<Repo['mode']>> = (['read_only', 'draft_pr'] as const).map((value) => ({ value, label: REPO_MODE_LABELS[value] }));
const WORK_OPTIONS: ReadonlyArray<SelectOption<keyof typeof WORK_LABELS>> = (['pick', 'automatic'] as const).map((value) => ({ value, label: WORK_LABELS[value] }));
const PRIORITY_OPTIONS: ReadonlyArray<SelectOption> = PRIORITY_LABELS.map((label, i) => ({ value: String(i), label }));

const HEALTH = {
  ok: { label: 'Healthy', icon: CircleCheck, tone: 'text-success' },
  degraded: { label: 'Degraded', icon: CircleAlert, tone: 'text-warning' },
  unreachable: { label: 'Unreachable', icon: CircleX, tone: 'text-danger' },
  unknown: { label: 'Unknown', icon: CircleHelp, tone: 'text-muted' },
} as const;

/** Exactly what the service may do in each mode; shown before anything is enabled. `note` says what starts, when enabling. */
function Permission({ name, mode, note }: { name: string; mode: Repo['mode']; note: string | null }) {
  return (
    <div className="flex flex-col gap-2">
      <p>
        In <strong className="font-semibold text-fg">{REPO_MODE_LABELS[mode]}</strong> mode CraftOps may, in <strong className="font-semibold text-fg">{name}</strong>:
      </p>
      <ul className="list-disc pl-5">
        {repoGrants(mode).map((grant) => (
          <li key={grant}>{grant}</li>
        ))}
      </ul>
      <p>{REPO_LIMITS}</p>
      {note && <p>{note}</p>}
    </div>
  );
}

/** What setting a repository to work by itself starts. Reads the tasks only while the question is open. */
function AutomaticNote({ repo }: { repo: Repo }) {
  return <p>{automaticNote(repo, useTasks())}</p>;
}

/** A draft stays local to this one confirmation, even if the table updates behind it. */
function EnableRepository({ repo, onClose }: { repo: Repo; onClose: () => void }) {
  const { api } = useSession().client;
  const live = useRealtime((s) => s.snapshot?.server.mode === 'live');
  const [product, setProduct] = useState('');
  const policy = useQuery((client) => client.policy(repo.id), [repo.id], live ? repo.id : null);
  const webOff = (policy.data?.effective as Policy | undefined)?.web?.access === false;
  const unavailable = !live ? 'Connect a live server to compare apps.' : webOff ? 'Web access is off for this repository. You can change it in Rules.' : null;
  const target = Number(parityDraft(repo).target);
  const requested = !repo.parity && !unavailable && !!product.trim();
  const note = !repo.autoStart && !unavailable && (requested || repo.parity) ? 'You choose which issues, pull requests and features to start.' : enableNote(repo);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Enable ${repoName(repo)}?`}
      confirmLabel="Enable repository"
      description={
        <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
          <Permission name={repoName(repo)} mode={repo.mode} note={note} />
          <div className="border-t border-line pt-3">
            {repo.parity ? (
              <p>{unavailable ?? `Saved reference discovery will resume. ${repo.parity.autoStart && canStartParity({ ...repo, enabled: true }) ? 'New proposals start automatically.' : 'You choose which proposals to start.'}`}</p>
            ) : (
              <TextField label="Reference app (optional)" value={product} onChange={setProduct} disabled={!!unavailable}
                maxLength={100} autoComplete="off" placeholder="Public product name"
                description={unavailable ?? `Enter a name to start ongoing web research using your budget. CraftOps keeps up to ${target} feature gaps ready for review. You choose what to build.`} />
            )}
          </div>
        </div>
      }
      onConfirm={async () => {
        const input = requested ? ParitySettings.safeParse({ product, target, autoStart: false }) : null;
        if (input && !input.success) throw new Error(input.error.issues[0]?.message);
        const parity = input?.data;
        const saved = await api.patchRepo(repo.id, { enabled: true, ...(parity && { parity }) });
        if (parity) verifyParity(saved, parity);
        toast.success(`Updated ${repoName(repo)}`);
      }}
    />
  );
}

interface RepoControls {
  gate: string | null;
  /** id of the repo whose change is in flight */
  pending: string | null;
  patch: (repo: Repo, patch: RepoPatch) => void;
}
/** Row controls reach the screen's action state by context so the column array stays stable. */
const ControlsContext = createContext<RepoControls>({ gate: null, pending: null, patch: () => {} });

const repoName = (r: Repo) => `${r.owner}/${r.name}`;

const EnabledCell = memo(function EnabledCell({ repo }: { repo: Repo }) {
  const { gate, pending, patch } = use(ControlsContext);
  // the switch shows what the server confirmed; it never flips ahead of the answer
  return <Switch hideLabel label={`${repo.enabled ? 'Disable' : 'Enable'} ${repoName(repo)}`} checked={repo.enabled} disabled={!!gate || pending === repo.id} onChange={(enabled) => patch(repo, { enabled })} />;
});

const ModeCell = memo(function ModeCell({ repo }: { repo: Repo }) {
  const { gate, pending, patch } = use(ControlsContext);
  return <Select inTable label={`Mode for ${repoName(repo)}`} value={repo.mode} options={MODE_OPTIONS} disabled={!!gate || pending === repo.id} onChange={(mode) => patch(repo, { mode })} />;
});

const WorkCell = memo(function WorkCell({ repo }: { repo: Repo }) {
  const { gate, pending, patch } = use(ControlsContext);
  return <Select inTable label={`Who picks the work in ${repoName(repo)}`} value={repo.autoStart ? 'automatic' : 'pick'} options={WORK_OPTIONS} disabled={!!gate || pending === repo.id} onChange={(work) => patch(repo, { autoStart: work === 'automatic' })} />;
});

const PriorityCell = memo(function PriorityCell({ repo }: { repo: Repo }) {
  const { gate, pending, patch } = use(ControlsContext);
  return <Select inTable label={`Priority for ${repoName(repo)}`} value={String(repo.priority)} options={PRIORITY_OPTIONS} disabled={!!gate || pending === repo.id} onChange={(p) => patch(repo, { priority: Number(p) })} />;
});

const COLUMNS: ReadonlyArray<Column<Repo>> = [
  { id: 'enabled', header: 'Enabled', className: 'w-14 shrink-0', cell: (r) => <EnabledCell repo={r} /> },
  {
    id: 'name',
    header: 'Repository',
    className: 'flex-[3]',
    cell: (r) => (
      <>
        {r.enabled ? (
          <Link href={`${TREE_PATH}&repo=${encodeURIComponent(r.id)}`} className="truncate rounded-sm font-medium hover:text-accent-text hover:underline" title={`Open workflows for ${repoName(r)}`}>{repoName(r)}</Link>
        ) : <span className="truncate font-medium">{repoName(r)}</span>}
        <span className="max-w-24 truncate font-mono text-sm text-muted max-[1350px]:hidden">{r.defaultBranch}</span>
        {r.policyOverride && (
          <Link href="/rules" title="This repository overrides the global policy. Open Rules to view it." className="shrink-0 rounded-sm">
            <Badge tone="info">Policy override</Badge>
          </Link>
        )}
        {r.enabled && (
          <Link href={`${COMPARE_PATH}?repo=${encodeURIComponent(r.id)}`} aria-label={`Compare reference app for ${repoName(r)}`}
            title={r.parity ? `Manage discovery for ${repoName(r)}` : `Compare reference app for ${repoName(r)}`}
            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-sm py-1 text-sm text-accent-text hover:underline">
            <Globe size={14} aria-hidden /><span className="max-[1200px]:sr-only">{r.parity ? 'Discovery' : 'Compare'}</span>
          </Link>
        )}
      </>
    ),
  },
  { id: 'work', header: 'Work', className: 'w-28 shrink-0', cell: (r) => <WorkCell repo={r} /> },
  { id: 'mode', header: 'Mode', className: 'w-28 shrink-0', cell: (r) => <ModeCell repo={r} /> },
  { id: 'priority', header: 'Priority', className: 'w-24 shrink-0', cell: (r) => <PriorityCell repo={r} /> },
  {
    id: 'health',
    header: 'Health',
    className: 'flex-[2]',
    cell: (r) => {
      const h = HEALTH[r.health];
      return (
        <>
          <h.icon size={14} aria-hidden className={cn('shrink-0', h.tone)} />
          <span className="shrink-0">{h.label}</span>
          {r.healthDetail && (
            <span className="truncate text-muted" title={r.healthDetail}>
              — {r.healthDetail}
            </span>
          )}
        </>
      );
    },
  },
  { id: 'synced', header: 'Last sync', className: 'w-20 shrink-0 justify-end text-muted max-[1180px]:hidden', cell: (r) => <RelativeTime iso={r.lastSyncedAt} /> },
];

/** The repository table with its controls. Also the first page, until a repository is enabled. */
export function RepoList() {
  const { api } = useSession().client;
  const repos = useRepos();
  const gate = useGate('admin');
  const action = useAction();
  // enabling a repo, or letting an enabled one publish or start work by itself, asks first and says exactly what is granted
  const [confirm, setConfirm] = useState<{ repo: Repo; patch: RepoPatch } | null>(null);

  const controls = useMemo<RepoControls>(() => {
    const send = (repo: Repo, patch: RepoPatch) => action.run(repo.id, () => api.patchRepo(repo.id, patch), `Updated ${repoName(repo)}`);
    return {
      gate,
      pending: action.pending,
      patch: (repo, patch) => {
        if (grantsMore(repo, patch)) setConfirm({ repo, patch });
        else void send(repo, patch);
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action.pending, action.run, api, gate]);

  const sorted = useMemo(() => [...repos].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.priority - b.priority || repoName(a).localeCompare(repoName(b))), [repos]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const enabled = useMemo(() => repos.filter((r) => r.enabled), [repos]);
  const unhealthy = useMemo(() => enabled.filter(hasHealthIssue), [enabled]);
  // typing stays instant with hundreds of repositories: the list catches up after the keystroke
  const deferredQuery = useDeferredValue(query);
  const visible = useMemo(() => {
    const matches = wordMatcher(deferredQuery);
    return sorted.filter((repo) => matches(repoName(repo)) && (filter === 'all' || !enabled.length || (repo.enabled && (filter === 'enabled' || hasHealthIssue(repo)))));
  }, [sorted, deferredQuery, filter, enabled.length]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-1.5">
        <span className="min-w-0 flex-1 text-muted">
          {gate ?? (enabled.length ? `${enabled.length} of ${repos.length} enabled` : 'Nothing is discovered or run in a repository until it is enabled.')} <ActionError error={action.error} />
        </span>
        {enabled.length > 0 && (
          <>
            <Link href={COMPARE_PATH} className="inline-flex items-center gap-1 rounded-sm text-accent-text hover:underline"><Globe size={14} aria-hidden /> Compare reference app</Link>
            <Select inline label="Show" value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'enabled', label: 'Enabled' }, { value: 'unhealthy', label: `Health issues (${unhealthy.length})` }]} />
          </>
        )}
        <SearchInput label="Search repositories" value={query} onChange={setQuery} className="w-56!" />
        <Button icon={<RefreshCw size={14} aria-hidden />} pending={action.pending === 'sync'} disabled={!!action.pending} disabledReason={gate} onClick={() => action.run('sync', () => api.syncRepos(), (list) => `Synced ${list.length} repositories from GitHub`)}>
          Sync from GitHub
        </Button>
      </div>
      {visible.length ? (
        <ControlsContext value={controls}>
          <VirtualTable rows={visible} columns={COLUMNS} getKey={(r) => r.id} label="Repositories" scrollKey="repositories" />
        </ControlsContext>
      ) : (
        <EmptyState title={sorted.length ? 'No repository matches.' : 'No repositories yet. Sync to read the repositories CraftOps can reach on GitHub.'} />
      )}
      {confirm?.patch.enabled ? (
        <EnableRepository key={confirm.repo.id} repo={repos.find((repo) => repo.id === confirm.repo.id) ?? confirm.repo} onClose={() => setConfirm(null)} />
      ) : confirm && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setConfirm(null)}
          {...(confirm.patch.autoStart
            ? { title: `Set ${repoName(confirm.repo)} to ${WORK_LABELS.automatic}?`, confirmLabel: `Set to ${WORK_LABELS.automatic}`, description: <AutomaticNote repo={confirm.repo} /> }
            : {
                title: `Allow draft pull requests in ${repoName(confirm.repo)}?`,
                confirmLabel: 'Allow draft PRs',
                description: <Permission name={repoName(confirm.repo)} mode={confirm.patch.mode ?? confirm.repo.mode} note={null} />,
              })}
          onConfirm={async () => {
            await api.patchRepo(confirm.repo.id, confirm.patch);
            toast.success(`Updated ${repoName(confirm.repo)}`);
          }}
        />
      )}
    </div>
  );
}

export const Repositories = memo(function Repositories() {
  return (
    <SnapshotGate>
      <RepoList />
    </SnapshotGate>
  );
});
