import { ApiRequestError, accepted } from '@craftops/api-client';
import { SEND_FIXES_NOTE, fixTargets, suggestedFixTarget, taskRef, type ChatMessage, type Task } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { router, useNavigation } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { confirmed } from '../lib/perform';
import { selectTasks } from '../lib/selectors';
import { getActive, useRealtime } from '../lib/session';

import { Button, Note, PickerSheet, T } from './ui';

/** Remember both commits the operator saw. A live update must never retarget a confirmation. */
type Selection = { sourceHeadSha: string; target: Task };

export function SendFixes({ source, messages, disabled }: { source: Task; messages: readonly Pick<ChatMessage, 'text'>[]; disabled: boolean }) {
  const navigation = useNavigation();
  const tasks = useRealtime(selectTasks);
  const targets = useMemo(() => fixTargets(source, tasks), [source, tasks]);
  const suggested = useMemo(() => suggestedFixTarget(targets, messages), [targets, messages]);
  const [picking, setPicking] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!targets.length && !selection) return null;

  const choose = (target: Task | undefined) => {
    setError(null);
    setSelection(target && source.headSha ? { target, sourceHeadSha: source.headSha } : null);
  };
  const target = selection?.target;
  const stale = selection && (source.headSha !== selection.sourceHeadSha || !targets.some((t) => t.id === selection.target.id && t.headSha === selection.target.headSha));
  const send = async () => {
    if (disabled || pending || stale || !selection || !target?.headSha) return;
    const input = { targetTaskId: target.id, sourceHeadSha: selection.sourceHeadSha, targetHeadSha: target.headSha };
    setPending(true);
    setError(null);
    const failure = await confirmed(async () => {
      try {
        accepted(await getActive().client.api.sendFixes(source.id, input));
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) throw new Error('Update the CraftOps server to send fixes to a PR.');
        throw err;
      }
    }, `Fixes queued for PR #${target.number}.`);
    setPending(false);
    if (failure) return setError(failure);
    setSelection(null);
    if (navigation.isFocused()) router.push({ pathname: '/tasks/[id]', params: { id: target.id } });
  };

  return (
    <>
      {target ? (
        <View style={styles.review}>
          <T weight="semibold">Send fixes from {taskRef(source)} to PR #{target.number}?</T>
          <T variant="secondary">{target.title}</T>
          <T variant="secondary" color="textMuted">{SEND_FIXES_NOTE}</T>
          {stale && !pending ? <Note tone="warning" icon="warning">The task or pull request changed. Cancel and choose again.</Note> : null}
          {error ? <Note tone="danger" icon="warning">{error}</Note> : null}
          <View style={styles.actions}>
            <Button label="Cancel" disabled={pending} onPress={() => choose(undefined)} />
            {targets.length > 1 && <Button label="Change PR" disabled={pending || disabled} onPress={() => setPicking(true)} />}
            <Button variant="primary" style={styles.send} label={pending ? 'Sending…' : `Send to PR #${target.number}`} pending={pending} disabled={disabled || !!stale} onPress={() => void send()} />
          </View>
        </View>
      ) : (
        <Button label={suggested ? `Send fixes to PR #${suggested.number}` : 'Send fixes to PR'} hint="Review the destination before sending." disabled={disabled} onPress={() => suggested ? choose(suggested) : setPicking(true)} />
      )}
      {picking && (
        <PickerSheet
          title="Send fixes to PR"
          options={targets.map((t) => ({ id: t.id, label: `#${t.number} · ${t.title}` }))}
          value={target?.id ?? ''}
          onChange={(id) => choose(targets.find((t) => t.id === id))}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  review: { gap: space[3] },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: space[3] },
  send: { flexGrow: 1 },
});
