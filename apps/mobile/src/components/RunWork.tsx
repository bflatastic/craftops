import { runSteps, toolLabel, type Run } from '@craftops/contracts';
import { radius, space } from '@craftops/design-tokens';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { selectLive } from '@/lib/selectors';
import { errorMessage, getActive, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

import { Button, Note, T } from './ui';

/** how much of a working run a phone shows: its latest steps, or the end of a validation's output */
const STEPS_SHOWN = 40;

/** What a run logged: what the agent said and every tool it used, the way a coding agent shows its own work. */
export function Steps({ run, lines }: { run: Run; lines: readonly string[] }) {
  const c = useColors();
  // a validation run prints what the repository's own commands print: shown as it is
  const output = run.role === 'validate';
  const steps = useMemo(() => (output ? [] : runSteps(lines).slice(-STEPS_SHOWN)), [output, lines]);
  if (output) {
    return lines.length > 0 ? (
      <View style={[styles.output, { backgroundColor: c.surfaceRaised }]}>
        <T variant="mono" selectable>
          {lines.slice(-STEPS_SHOWN).join('\n')}
        </T>
      </View>
    ) : null;
  }
  return steps.map((step, index) =>
    step.kind === 'tool' ? (
      <View key={index} accessible accessibilityLabel={`${toolLabel(step.name)} ${step.summary}`} style={styles.tool}>
        <T variant="secondary" color="textMuted" weight="semibold">
          {toolLabel(step.name)}
        </T>
        <T variant="mono" color="textMuted" numberOfLines={1} style={styles.fill}>
          {step.summary}
        </T>
      </View>
    ) : (
      <T key={index} selectable>
        {step.text}
      </T>
    ),
  );
}

/** A finished run in the thread: closed until asked for, so a long task stays readable. Its steps are read from the server when it is opened. */
export function RunWork({ run }: { run: Run }) {
  const c = useColors();
  const live = useRealtime(selectLive);
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<readonly string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = () => {
    setOpen(!open);
    setError(null);
    if (open || lines) return;
    getActive()
      .client.api.runLog(run.taskId, run.id)
      .then(setLines, (err: unknown) => setError(errorMessage(err, 'What it did could not be loaded.')));
  };
  return (
    <>
      <Button label={open ? 'Hide what it did' : 'Show what it did'} disabled={!live && !lines && !open} pending={open && !lines && !error} onPress={toggle} style={styles.start} />
      {open && error ? (
        <Note tone="danger" icon="warning">
          {error}
        </Note>
      ) : null}
      {open && lines ? (
        <View style={[styles.steps, { borderLeftColor: c.border }]}>
          {lines.length ? <Steps run={run} lines={lines} /> : <T variant="secondary" color="textMuted">No output was recorded.</T>}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  steps: { gap: space[4], paddingLeft: space[5], borderLeftWidth: StyleSheet.hairlineWidth },
  start: { alignSelf: 'flex-start' },
  tool: { flexDirection: 'row', alignItems: 'baseline', gap: space[3] },
  output: { paddingHorizontal: space[5], paddingVertical: space[4], borderRadius: radius.md },
});
