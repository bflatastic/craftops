import { PERFORMANCE_GUIDE, USAGE_DAYS, modelComparison, type ModelComparisonRow, type ModelPerformance } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { memo, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { FilteredList } from '@/components/FilteredList';
import { StatusStrip } from '@/components/StatusStrip';
import { Chips, ListPlaceholder, Note, Row, T, useRefresh } from '@/components/ui';
import { formatElapsed } from '@/lib/format';
import { usePerformance } from '@/lib/performance';
import { repoLabel, selectQueueRepos } from '@/lib/selectors';
import { useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

const RANGES = USAGE_DAYS.map((id) => ({ id, label: `${id} days` }));
const EMPTY: ModelPerformance[] = [];
const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

const ModelRow = memo(function ModelRow({ row }: { row: ModelComparisonRow }) {
  const { item, label, role, approval, writesCode } = row;
  const median = item.medianMs;
  const duration = median === null ? null : median < 60_000 ? `${Math.floor(median / 1000)}s` : formatElapsed(median);
  return (
    <Row accessible style={styles.row}>
      <View style={styles.line}>
        <T weight="semibold">{label}</T>
        <T variant="secondary" color="accentText">{role}</T>
      </View>
      <T variant="secondary" style={styles.numbers}>
        {item.succeeded} of {item.runs} succeeded{duration && ` · ${duration} median`}
      </T>
      {writesCode && <T variant="secondary" style={styles.numbers}>
        {approval ? `${approval} approved · ${item.approved} of ${item.reviewed} reviewed commits` : 'No reviewed commits yet'}
      </T>}
      <T variant="caption" color="textMuted" style={styles.numbers}>Tokens per run · {tokens.format(row.input)} in · {tokens.format(row.output)} out</T>
      <T variant="caption" color="textMuted" style={styles.numbers}>Cache per run · {tokens.format(row.read)} read · {tokens.format(row.write)} written</T>
    </Row>
  );
});

const keyOf = (row: ModelComparisonRow) => row.key;
const renderRow = ({ item }: { item: ModelComparisonRow }) => <ModelRow row={item} />;

export default function PerformanceScreen() {
  const c = useColors();
  const [days, setDays] = useState(30);
  const [picked, setPicked] = useState('');
  const { data, error, refresh } = usePerformance(days);
  const { refreshControl } = useRefresh(refresh);
  const repos = useRealtime(selectQueueRepos);
  const names = useMemo(() => new Map(repos.map((repo) => [repo.id, repoLabel(repo)])), [repos]);
  const { rows, repositories, repoId } = useMemo(() => modelComparison(data ?? EMPTY, names, picked), [data, names, picked]);
  return (
    <FilteredList
      filters={{ repo: repoId, group: String(days) }}
      data={rows}
      renderItem={renderRow}
      keyExtractor={keyOf}
      refreshControl={refreshControl}
      contentContainerStyle={styles.content}
      ListHeaderComponent={
        <View style={[styles.header, { backgroundColor: c.bg, borderBottomColor: c.border }]}>
          <StatusStrip />
          <Chips label="Date range" options={RANGES} value={days} onChange={setDays} />
          {repositories.length > 0 && <Chips label="Repository" options={repositories} value={repoId} onChange={setPicked} />}
          {data && error && <Note style={styles.note} tone="warning" icon="warning">{`${error} Pull to retry.`}</Note>}
        </View>
      }
      ListEmptyComponent={
        <ListPlaceholder phase={error ? 'error' : data ? 'ready' : 'loading'} error={error} onRetry={() => void refresh()}
          title={`No completed model runs in the last ${days} days.`} />
      }
      ListFooterComponent={rows.length ? <Note style={styles.note}>{PERFORMANCE_GUIDE}</Note> : undefined}
    />
  );
}

const styles = StyleSheet.create({
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  content: { paddingBottom: space[8] },
  row: { flexDirection: 'column', alignItems: 'stretch', flexWrap: 'nowrap' },
  line: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: space[2] },
  numbers: { fontVariant: ['tabular-nums'] },
  note: { paddingHorizontal: space[6], paddingVertical: space[4] },
});
