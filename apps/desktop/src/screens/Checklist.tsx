import type { SetupItem } from '@craftops/contracts';
import { CircleAlert, CircleCheck, CircleDashed, CircleX, RefreshCw } from 'lucide-react';
import { useQuery } from '../app/store';
import { Button, cn, DataState, Section, Strip } from '../ui';

const ITEM_STATUS: Record<SetupItem['status'], { label: string; icon: typeof CircleCheck; tone: string }> = {
  ok: { label: 'Ready', icon: CircleCheck, tone: 'text-success' },
  warn: { label: 'Check', icon: CircleAlert, tone: 'text-warning' },
  error: { label: 'Problem', icon: CircleX, tone: 'text-danger' },
  not_configured: { label: 'Not set up', icon: CircleDashed, tone: 'text-muted' },
};

const useSetupHealth = () => useQuery((api) => api.setupHealth(), []);

/** What the server can reach and what it still needs: GitHub, the agents, isolation, the rules. */
export function SetupChecklist() {
  const query = useSetupHealth();
  return (
    <Section
      title="Server checklist"
      aside={
        <Button variant="ghost" icon={<RefreshCw size={14} aria-hidden />} pending={query.loading && query.data !== undefined} onClick={query.reload}>
          Check again
        </Button>
      }
    >
      <DataState query={query} rows={8}>
        {(health) => (
          <ul aria-label="Server checklist" className="divide-y divide-line border-y border-line">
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

/** Only what stops work from starting, for the first page. Nothing is shown while all is well, or while it is still being checked. */
export function SetupProblems() {
  const { data } = useSetupHealth();
  return data?.items
    .filter((item) => item.status === 'error')
    .map((item) => (
      <Strip key={item.id} tone="danger" icon={<CircleX size={14} aria-hidden />}>
        {item.label}: {item.detail}
        {item.action && ` ${item.action}`}
      </Strip>
    ));
}
