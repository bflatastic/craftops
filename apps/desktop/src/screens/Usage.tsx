import { PERFORMANCE_GUIDE, USAGE_DAYS, modelComparison, type ModelComparisonRow, type ModelPerformance, type UsageBucket, type UsageReport, type UsageSummary } from '@craftops/contracts';
import { layout } from '@craftops/design-tokens';
import { memo, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useRepoNames, useUsageSummary } from '../app/store';
import { formatDuration, formatMoney, formatPercent } from '../lib/format';
import { Button, DataState, DefList, EmptyState, Meter, Money, Page, Section, Select, Tokens, VirtualTable, type Column } from '../ui';

const RANGES = USAGE_DAYS.map((days) => ({ value: `${days}` as const, label: `Last ${days} days` }));
type Range = (typeof RANGES)[number]['value'];

const GROUPS = [
  { value: 'model', label: 'Model' },
  { value: 'provider', label: 'Provider' },
  { value: 'role', label: 'Role' },
  { value: 'repoId', label: 'Repository' },
] as const;
type GroupKey = (typeof GROUPS)[number]['value'];

const SUMMED = ['runs', 'failedRuns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd', 'estimatedCostUsd', 'elapsedMs'] as const;
/** Buckets summed under one key (a day, a model, a repository…). */
type Totals = { key: string } & Record<(typeof SUMMED)[number], number>;

const zero = (key: string): Totals => ({ key, runs: 0, failedRuns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, estimatedCostUsd: 0, elapsedMs: 0 });

function aggregate(buckets: readonly UsageBucket[], keyOf: (b: UsageBucket) => string): Totals[] {
  const byKey = new Map<string, Totals>();
  for (const b of buckets) {
    const key = keyOf(b);
    let totals = byKey.get(key);
    if (!totals) byKey.set(key, (totals = zero(key)));
    for (const field of SUMMED) totals[field] += b[field];
  }
  return [...byKey.values()];
}

const DAY_MS = 86_400_000;
/** One entry per calendar day from the first to the last day with data; quiet days are real zeros, not gaps. */
function dailyTotals(buckets: readonly UsageBucket[]): Totals[] {
  const days = aggregate(buckets, (b) => b.day).sort((a, b) => a.key.localeCompare(b.key));
  const first = Date.parse(days[0]?.key ?? '');
  const last = Date.parse(days[days.length - 1]?.key ?? '');
  // days the client cannot parse are shown as the server sent them
  if (Number.isNaN(first) || Number.isNaN(last)) return days;
  const byDay = new Map(days.map((d) => [d.key, d]));
  const filled: Totals[] = [];
  for (let t = first; t <= last; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    filled.push(byDay.get(day) ?? zero(day));
  }
  return filled;
}

const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayLabel = (day: string) => (Number.isNaN(Date.parse(day)) ? day : dayFormat.format(Date.parse(day)));

/* ───────────── tables ───────────── */

const NUM = 'w-16 shrink-0 justify-end';
const COST: Column<Totals> = { id: 'cost', header: 'Cost', className: NUM, cell: (t) => <Money value={t.costUsd} /> };
const ESTIMATED: Column<Totals> = { id: 'estimated', header: 'Estimated', className: NUM, cell: (t) => (t.estimatedCostUsd > 0 ? <Money value={t.estimatedCostUsd} /> : <span className="text-muted">—</span>) };
const RUNS: Column<Totals> = { id: 'runs', header: 'Runs', className: NUM, cell: (t) => t.runs };
const FAILED: Column<Totals> = { id: 'failed', header: 'Failed', className: NUM, cell: (t) => t.failedRuns };

const DAILY_COLUMNS: ReadonlyArray<Column<Totals>> = [{ id: 'day', header: 'Day', className: 'flex-1', cell: (t) => dayLabel(t.key) }, COST, ESTIMATED, RUNS, FAILED];
const BREAKDOWN_COLUMNS: ReadonlyArray<Column<Totals>> = [
  { id: 'name', header: 'Name', className: 'flex-1', cell: (t) => <span className="truncate" title={t.key}>{t.key}</span> },
  RUNS,
  FAILED,
  COST,
  ESTIMATED,
  { id: 'in', header: 'Input', className: NUM, cell: (t) => <Tokens value={t.inputTokens} /> },
  { id: 'out', header: 'Output', className: NUM, cell: (t) => <Tokens value={t.outputTokens} /> },
  {
    id: 'cache',
    header: 'Cache read / write',
    className: 'w-36 shrink-0 justify-end max-[1180px]:hidden',
    cell: (t) => (
      <>
        <Tokens value={t.cacheReadTokens} /> / <Tokens value={t.cacheWriteTokens} />
      </>
    ),
  },
  { id: 'elapsed', header: 'Elapsed', className: NUM, cell: (t) => formatDuration(t.elapsedMs) },
];

const PERFORMANCE_COLUMNS: ReadonlyArray<Column<ModelComparisonRow>> = [
  { id: 'role', header: 'Role', className: 'w-16 shrink-0 text-muted', cell: (row) => row.role },
  { id: 'model', header: 'Model', className: 'flex-1', cell: ({ label, item }) => <span className="truncate" title={`${item.provider} · ${label}`}>{label}</span> },
  { id: 'runs', header: 'Succeeded', className: 'w-18 shrink-0 justify-end', cell: ({ item }) => `${item.succeeded}/${item.runs}` },
  { id: 'median', header: 'Median', className: NUM, cell: ({ item }) => item.medianMs === null ? <span title="No successful runs">—</span> : formatDuration(item.medianMs) },
  {
    id: 'approved', header: 'Approved', className: 'w-30 shrink-0 justify-end',
    cell: ({ item, approval, writesCode }) => approval
      ? <><span className="text-muted">{item.approved}/{item.reviewed}</span><span className="font-medium">{approval}</span></>
      : <span className="text-muted">{writesCode ? 'No reviews' : '—'}</span>,
  },
  { id: 'tokens', header: 'In / out', className: 'w-24 shrink-0 justify-end', cell: (row) => <><Tokens value={row.input} /> / <Tokens value={row.output} /></> },
  { id: 'cache', header: 'Cache read / write', className: 'w-30 shrink-0 justify-end', cell: (row) => <><Tokens value={row.read} /> / <Tokens value={row.write} /></> },
];

/** A table sized to its rows, scrolling inside itself past `maxRows`. */
function UsageTable<T extends { key: string }>({ label, rows, columns, maxRows }: { label: string; rows: readonly T[]; columns: ReadonlyArray<Column<T>>; maxRows: number }) {
  return (
    <div className="flex flex-col border-t border-line" style={{ height: (Math.min(rows.length, maxRows) + 1) * layout.rowHeight + 1 /* the top border */ }}>
      <VirtualTable label={label} rows={rows} columns={columns} getKey={(t) => t.key} />
    </div>
  );
}

const Performance = memo(function Performance({ data, names }: { data: ModelPerformance[]; names: ReadonlyMap<string, string> }) {
  const [picked, setPicked] = useState('');
  const { repositories, repoId, rows } = useMemo(() => modelComparison(data, names, picked), [data, names, picked]);
  const options = repositories.map(({ id, label }) => ({ value: id, label }));
  return (
    <Section title="Model performance" aside={
      options.length > 1
        ? <Select inline searchable={options.length > 8} label="Repository" options={options} value={repoId} onChange={setPicked} />
        : <span className="truncate">{options[0]?.label}</span>
    }>
      <UsageTable key={repoId} label="Model performance by role" rows={rows} columns={PERFORMANCE_COLUMNS} maxRows={10} />
      <p className="pt-2 text-sm text-muted">{PERFORMANCE_GUIDE}</p>
    </Section>
  );
});

/* ───────────── chart ───────────── */

/** Bars are stretched by the viewBox, so every label is HTML text outside the SVG; each bar names itself on hover. */
function SpendChart({ days }: { days: readonly Totals[] }) {
  const peak = days.reduce((best, d) => (d.costUsd > best.costUsd ? d : best), days[0]!);
  const total = days.reduce((sum, d) => sum + d.costUsd, 0);
  const first = dayLabel(days[0]!.key);
  const last = dayLabel(days[days.length - 1]!.key);
  return (
    <figure className="m-0 flex flex-col gap-1" style={{ maxWidth: days.length * 40 }}>
      <div className="text-sm text-muted">Highest day: {formatMoney(peak.costUsd)} on {dayLabel(peak.key)}</div>
      <svg
        role="img"
        aria-label={`Daily spend from ${first} to ${last}: ${formatMoney(total)} in total, highest ${formatMoney(peak.costUsd)} on ${dayLabel(peak.key)}.`}
        viewBox={`0 0 ${days.length * 10} 100`}
        preserveAspectRatio="none"
        className="h-28 w-full border-b border-line-strong"
      >
        {days.map((d, i) => {
          // any spend stays visible as at least a sliver
          const height = d.costUsd > 0 ? Math.max(1.5, (d.costUsd / peak.costUsd) * 100) : 0;
          return (
            <rect key={d.key} x={i * 10 + 1} y={100 - height} width={8} height={height} className="fill-accent">
              <title>{`${dayLabel(d.key)}: ${formatMoney(d.costUsd)}`}</title>
            </rect>
          );
        })}
      </svg>
      <figcaption className="flex justify-between text-sm text-muted">
        <span>{first}</span>
        <span>{last}</span>
      </figcaption>
    </figure>
  );
}

/* ───────────── sections ───────────── */

function Budget({ label, spent, limit, estimated }: { label: string; spent: number; limit: number; estimated: boolean }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)_auto] items-center gap-x-6 py-2">
      <span className="text-muted">{label}</span>
      <Meter label={`${label} spend against the limit`} value={spent} max={limit} />
      <span>
        <Money value={spent} estimated={estimated} /> <span className="text-muted">of {formatMoney(limit)}</span>
        {limit > 0 && <span className="text-muted"> · {formatPercent(spent / limit)}</span>}
      </span>
    </div>
  );
}

/** "—" always comes with the reason there is no number. */
const unavailable = (why: string): ReactNode => (
  <>
    <span aria-hidden>—</span> <span className="text-muted">{why}</span>
  </>
);

function Report({ report, summary, range, onRange }: { report: UsageReport; summary: UsageSummary; range: Range; onRange: (range: Range) => void }) {
  const repoNames = useRepoNames();
  const [group, setGroup] = useState<GroupKey>('model');
  const [asTable, setAsTable] = useState(false);
  const { buckets } = report;
  const days = useMemo(() => dailyTotals(buckets), [buckets]);
  const total = useMemo(() => aggregate(buckets, () => 'all')[0] ?? zero('all'), [buckets]);
  const breakdown = useMemo(
    () => aggregate(buckets, (b) => (group === 'repoId' ? (repoNames.get(b.repoId) ?? b.repoId) : b[group])).sort((a, b) => b.costUsd - a.costUsd || a.key.localeCompare(b.key)),
    [buckets, group, repoNames],
  );
  const rangeLabel = RANGES.find((r) => r.value === range)!.label.toLowerCase();

  return (
    <>
      <Section title="Spend against limits">
        <div className="divide-y divide-line border-y border-line">
          <Budget label="Today" spent={summary.todayUsd} limit={summary.dailyLimitUsd} estimated={summary.estimated} />
          <Budget label="This month" spent={summary.monthUsd} limit={summary.monthlyLimitUsd} estimated={summary.estimated} />
        </div>
        <p className="pt-2 text-muted">
          {summary.estimated
            ? 'Marked ~ because some runs did not report their cost; those were estimated from a price table. The rest is measured.'
            : 'All cost shown is measured: it was reported by the providers, not estimated.'}
        </p>
      </Section>

      {!!report.performance?.length && <Performance data={report.performance} names={repoNames} />}

      {buckets.length === 0 ? (
        <Section title="Daily spend">
          <EmptyState title={`No agent runs were recorded in the ${rangeLabel}.`} action={range !== '90' ? <Button onClick={() => onRange('90')}>Show the last 90 days</Button> : undefined} />
        </Section>
      ) : (
        <>
          <Section
            title="Daily spend"
            aside={
              <Button variant="ghost" aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>
                {asTable ? 'Show as chart' : 'Show as table'}
              </Button>
            }
          >
            {asTable ? <UsageTable label="Daily spend" rows={days} columns={DAILY_COLUMNS} maxRows={8} /> : <SpendChart days={days} />}
          </Section>

          <Section title="Breakdown" aside={<Select inline label="Group by" value={group} onChange={setGroup} options={GROUPS} />}>
            <UsageTable label={`Usage by ${GROUPS.find((g) => g.value === group)!.label.toLowerCase()}`} rows={breakdown} columns={BREAKDOWN_COLUMNS} maxRows={10} />
          </Section>

          <Section title="Tokens">
            <DefList
              items={[
                ['Input', <Tokens key="i" value={total.inputTokens} />],
                ['Output', <Tokens key="o" value={total.outputTokens} />],
                ['Cache read', <Tokens key="r" value={total.cacheReadTokens} />],
                ['Cache write', <Tokens key="w" value={total.cacheWriteTokens} />],
                ['Runs', `${total.runs} (${total.failedRuns} failed)`],
                ['Agent time', formatDuration(total.elapsedMs)],
              ]}
            />
          </Section>
        </>
      )}

      <Section title="Outcomes">
        <DefList
          items={[
            ['Cost per reviewed PR', report.costPerReviewedPrUsd === null ? unavailable(`No pull request reached merge review in the ${rangeLabel}.`) : <Money key="c" value={report.costPerReviewedPrUsd} />],
            ['Success rate', report.successRate === null ? unavailable(`The server has no success rate for the ${rangeLabel} yet.`) : formatPercent(report.successRate)],
            ['Revision rate', report.revisionRate === null ? unavailable(`The server has no revision rate for the ${rangeLabel} yet.`) : formatPercent(report.revisionRate)],
          ]}
        />
      </Section>
    </>
  );
}

export const Usage = memo(function Usage() {
  const [range, setRange] = useState<Range>('30');
  const query = useQuery((api) => api.usage(Number(range)), [range]);
  // the realtime summary is fresher than the report it arrived with
  const liveSummary = useUsageSummary();
  return (
    <Page>
      <div className="flex items-center justify-between gap-3">
        <p className="text-muted">What the agents cost, where it went, and what it produced.</p>
        <Select inline label="Range" value={range} onChange={setRange} options={RANGES} />
      </div>
      <DataState query={query} rows={8}>
        {(report) => <Report report={report} summary={liveSummary ?? report.summary} range={range} onRange={setRange} />}
      </DataState>
    </Page>
  );
});
