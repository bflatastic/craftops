import type { Policy, SetupItem } from '@craftops/contracts';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, RefreshCw } from 'lucide-react';
import { memo, useMemo } from 'react';
import { navigate } from '../app/router';
import { SnapshotGate } from '../app/Shell';
import { useSession } from '../app/session';
import { useAction, useGate, useQuery, useServer, useTasks } from '../app/store';
import { formatMoney } from '../lib/format';
import { groupOf, upcomingTasks } from '../lib/tasks';
import { ActionError, Button, cn, DataState, DefList, EmptyState, Page, Row, Rows, Section, StatusBadge } from '../ui';
import { RepoList } from './Repositories';

const ITEM_STATUS: Record<SetupItem['status'], { label: string; icon: typeof CircleCheck; tone: string }> = {
  ok: { label: 'Ready', icon: CircleCheck, tone: 'text-success' },
  warn: { label: 'Check', icon: CircleAlert, tone: 'text-warning' },
  error: { label: 'Problem', icon: CircleX, tone: 'text-danger' },
  not_configured: { label: 'Not set up', icon: CircleDashed, tone: 'text-muted' },
};
const PREVIEW_SHOWN = 8;

function Checklist({ query }: { query: ReturnType<typeof useSetupHealth> }) {
  return (
    <Section
      title="1. Server checklist"
      aside={
        <Button variant="ghost" icon={<RefreshCw size={14} aria-hidden />} pending={query.loading && query.data !== undefined} onClick={query.reload}>
          Check again
        </Button>
      }
    >
      <DataState query={query} rows={8}>
        {(health) => (
          <ul aria-label="Setup checklist" className="divide-y divide-line border-y border-line">
            {health.items.map((item) => {
              const status = ITEM_STATUS[item.status];
              return (
                <li key={item.id} className="flex items-start gap-3 py-2">
                  <status.icon size={15} aria-hidden className={cn('mt-0.5 shrink-0', status.tone)} />
                  <span className="w-28 shrink-0 font-medium">{item.label}</span>
                  <span className="w-20 shrink-0 text-muted">{status.label}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block break-words">{item.detail}</span>
                    {item.action && <span className="block break-words text-muted">Next: {item.action}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </DataState>
    </Section>
  );
}

const useSetupHealth = () => useQuery((api) => api.setupHealth(), []);

function EligiblePreview() {
  const tasks = useTasks();
  const eligible = useMemo(() => upcomingTasks(tasks).filter((t) => groupOf(t.state) === 'backlog'), [tasks]);
  return (
    <Section title="3. Work that would be picked up" aside={eligible.length > 0 && <span>{eligible.length} eligible</span>}>
      {eligible.length ? (
        <>
          <Rows label="Eligible tasks (read-only preview)">
            {eligible.slice(0, PREVIEW_SHOWN).map((t) => (
              <Row key={t.id}>
                <StatusBadge state={t.state} className="w-32 shrink-0" />
                <span className="shrink-0 text-muted">#{t.number}</span>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
              </Row>
            ))}
          </Rows>
          <p className="pt-1.5 text-sm text-muted">A read-only preview. Nothing starts until you choose “Start automation” below.</p>
        </>
      ) : (
        <EmptyState title="No eligible work yet. Enable a repository above; issues need a trusted label to be picked up." />
      )}
    </Section>
  );
}

function Limits() {
  const policy = useQuery((api) => api.policy(null), []);
  const { setSetupPending } = useSession();
  return (
    <Section
      title="4. Budgets and concurrency"
      aside={
        <Button
          variant="ghost"
          onClick={() => {
            // leaves the checklist without changing whether automation runs; Settings can reopen it
            setSetupPending(false);
            navigate('/rules');
          }}
        >
          Edit in Rules
        </Button>
      }
    >
      <DataState query={policy} rows={4}>
        {(doc) => {
          const p = doc.effective as Policy;
          return (
            <DefList
              items={[
                ['Agents at once', `${p.concurrency.global} across all repositories, ${p.concurrency.perRepo} per repository`],
                ['Daily budget', formatMoney(p.budgets.dailyUsd)],
                ['Monthly budget', formatMoney(p.budgets.monthlyUsd)],
                ['Per task', `${formatMoney(p.budgets.perTaskUsd)}, ${p.budgets.perRunMinutes} minutes per run`],
                ['Review', p.review.required ? `Independent review required, up to ${p.review.maxRevisions} revisions` : 'Independent review not required'],
              ]}
            />
          );
        }}
      </DataState>
    </Section>
  );
}

/** Live-mode onboarding. Nothing is enabled by opening it; it ends with an explicit choice. */
export const Setup = memo(function Setup() {
  const { client, setSetupPending } = useSession();
  const server = useServer();
  const health = useSetupHealth();
  const gate = useGate();
  const action = useAction();
  const notReady = health.data && !health.data.liveReady ? 'The checklist has problems to resolve before automation can start' : null;

  const finish = (start: boolean) =>
    action.run(
      start ? 'start' : 'paused',
      async () => {
        // only ask the server to change what is not already so
        if (start && server?.paused) await client.api.resume();
        if (!start && server && !server.paused) await client.api.pause('Left paused during setup');
        setSetupPending(false);
        navigate('/');
      },
      start ? 'Automation started' : 'Automation left paused',
    );

  return (
    <main className="flex h-full flex-col">
      <header className="flex h-(--co-layout-topbar-height) shrink-0 items-center gap-3 border-b border-line px-6">
        <h1 className="min-w-0 flex-1 truncate text-md font-semibold">Set up CraftOps</h1>
        <span className="text-muted">{server ? (server.paused ? 'Automation is paused' : 'Automation is running') : 'Connecting…'}</span>
        <Button variant="ghost" onClick={() => setSetupPending(false)}>
          Skip for now
        </Button>
      </header>
      <SnapshotGate>
        <Page>
          <p className="text-muted">You are paired with a live server. Review what it can reach and what it may do, then decide whether automation starts. You can come back to this from Settings.</p>
          <Checklist query={health} />
          <Section title="2. Repositories">
            <div className="flex h-72 flex-col border-b border-line">
              <RepoList />
            </div>
          </Section>
          <EligiblePreview />
          <Limits />
          <Section title="5. Start">
            <div className="flex flex-col gap-3 border-y border-line py-3">
              <p>Starting lets agents pick up eligible work in enabled repositories, within the budgets above. Draft pull requests are merged by a human, on GitHub, unless you turn on merging in Rules.</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="md" pending={action.pending === 'start'} disabled={!!action.pending} disabledReason={gate ?? notReady} onClick={() => finish(true)}>
                  Start automation
                </Button>
                <Button size="md" pending={action.pending === 'paused'} disabled={!!action.pending} disabledReason={gate} onClick={() => finish(false)}>
                  Leave paused
                </Button>
                <ActionError error={action.error} />
              </div>
              {/* the reason is also the button's tooltip; a blocked final step must say why without a hover */}
              {(gate ?? notReady) && <p className="text-muted">{gate ?? notReady}.</p>}
            </div>
          </Section>
        </Page>
      </SnapshotGate>
    </main>
  );
});
