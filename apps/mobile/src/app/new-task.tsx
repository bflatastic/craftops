import { accepted } from '@craftops/api-client';
import { CHAT_LIMITS, ITEM_INPUT, ITEM_PLACEHOLDER, NEW_TASK_HELP, NEW_TASK_LABELS, NEW_TASK_TYPES, PLAN_HELP, PLAN_INPUT, PLAN_PLACEHOLDER, itemRefStatus, roadmapDraft, type NewTaskType } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { FileTray, useFiles } from '@/components/Files';
import { Button, Chips, IconButton, Input, Note, PickerSheet, Row, T, type ChipOption } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { confirmed } from '@/lib/perform';
import { repoLabel, selectLive, selectRepos, selectTasks } from '@/lib/selectors';
import { getActive, useRealtime } from '@/lib/session';

const TYPES: ChipOption<NewTaskType>[] = NEW_TASK_TYPES.map((id) => ({ id, label: NEW_TASK_LABELS[id] }));
const NOT_PICKED = 'Choose';

/** One choice that opens a searchable sheet: the label, and what is chosen now. */
function Choice({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  return (
    <Row onPress={onPress} accessibilityLabel={`${label}: ${value}`} accessibilityHint="Opens the list to choose from.">
      <T color="textMuted">{label}</T>
      <T numberOfLines={1} ellipsizeMode="middle" style={styles.value}>
        {value}
      </T>
    </Row>
  );
}

/**
 * Work the user asks for in their own words. A feature or a bug fix becomes a task that starts at once; an issue or pull
 * request named by its number or link is sent to work. What is written here is the first message of the task's chat, which opens once the server took it.
 */
export default function NewTaskScreen() {
  // the repository the task list was filtered to
  const params = useLocalSearchParams<{ repo?: string; report?: string; type?: string }>();
  const files = useFiles();
  const repos = useRealtime(selectRepos);
  const enabled = repos.filter((r) => r.enabled);
  const tasks = useRealtime(selectTasks);
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive));

  const [type, setType] = useState<NewTaskType>(params.type === 'plan' ? 'plan' : 'feature');
  const [goal, setGoal] = useState('');
  const plan = type === 'plan';
  const [picked, setPicked] = useState(params.repo ?? '');
  const [draft] = useState(() => params.report && enabled.some((r) => r.id === params.repo) ? roadmapDraft(tasks.find((t) => t.id === params.report && t.repoId === params.repo)) : null);
  const [title, setTitle] = useState(draft?.title ?? '');
  const [issue, setIssue] = useState('');
  const [text, setText] = useState(draft?.text ?? '');
  const [picking, setPicking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const slugs = useMemo(() => new Map(repos.filter((r) => r.enabled).map((r) => [`${r.owner}/${r.name}`.toLowerCase(), r.id])), [repos]);
  const picks = enabled.find((r) => r.id === picked) ?? (enabled.length === 1 ? enabled[0]! : null);
  // a link to another enabled repository picks that repository
  const item = type === 'issue' ? itemRefStatus(issue, picks?.id ?? '', tasks, slugs) : null;
  const repo = item ? (enabled.find((r) => r.id === item.repoId) ?? null) : picks;
  const repoOptions = enabled.map((r) => ({ id: r.id, label: repoLabel(r) }));
  const missing = !enabled.length ? 'No repository is enabled yet. Enable one under Settings, Repositories.' : item ? (item.problem && `${item.problem}.`) : !repo ? 'Choose a repository.' : plan ? (goal.trim() ? null : 'Describe your goal.') : title.trim() ? null : 'Give the task a title.';

  const create = async () => {
    if (!repo || missing || pending || block) return;
    setPending(true);
    setError(null);
    let taskId = '';
    const failure = await confirmed(async () => {
      taskId = accepted(await getActive().client.api.createTask(plan ? { repoId: repo.id, type: 'plan', text: goal.trim() } : { repoId: repo.id, type, title, issue: item?.number ?? null, text: text.trim(), attachments: await files.encoded() })).taskId;
    }, `${NEW_TASK_LABELS[type]} accepted by the server.`);
    if (failure) {
      setPending(false);
      return setError(failure);
    }
    // the chat takes this screen's place: going back from it leads to the task list, not to a filled-in form
    if (plan) router.replace({ pathname: '/tasks/[id]', params: { id: taskId } });
    else router.replace({ pathname: '/chat/[id]', params: { id: taskId } });
  };

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      <View>
        <Chips label="Type of task" options={TYPES} value={type} onChange={setType} disabled={pending} />
        <T variant="secondary" color="textMuted" style={styles.help}>
          {NEW_TASK_HELP[type]}
        </T>
      </View>
      <View>
        <Choice label="Repository" value={repo ? repoLabel(repo) : NOT_PICKED} onPress={() => setPicking(true)} />
      </View>
      <View style={styles.fields}>
        {plan ? (
          <Input label={PLAN_INPUT} helper={PLAN_HELP} placeholder={PLAN_PLACEHOLDER} value={goal}
            onChangeText={setGoal} maxLength={CHAT_LIMITS.textChars} editable={!pending} multiline textAlignVertical="top" style={styles.text} />
        ) : <>
          {type === 'issue' ? (
            <Input label={ITEM_INPUT} placeholder={ITEM_PLACEHOLDER} helper={item?.note ?? undefined} value={issue} onChangeText={setIssue} maxLength={300} editable={!pending}
              autoCapitalize="none" autoCorrect={false} returnKeyType="next" />
          ) : <Input label="Title" placeholder={type === 'fix' ? 'What is wrong' : 'What to build'} value={title} onChangeText={setTitle} maxLength={200} editable={!pending} returnKeyType="next" />}
          <Input
            label={type === 'issue' ? 'Instructions (optional)' : 'Instructions'}
            helper="The first message of the task's chat."
            placeholder={type === 'fix' ? 'What happens, what should happen, and how to see it' : type === 'issue' ? 'Anything the issue does not say' : 'What it does, where it belongs, and how to tell it is done'}
            value={text}
            onChangeText={setText}
            maxLength={CHAT_LIMITS.textChars}
            editable={!pending}
            multiline
            textAlignVertical="top"
            style={styles.text}
          />
          <FileTray files={files} />
          <View style={styles.attach}>
            {/* two plain buttons, not a sheet: a system picker cannot open while a sheet is still closing */}
            <IconButton icon="photo" label="Attach photos" disabled={pending || files.full} onPress={files.pickPhotos} />
            <IconButton icon="attach" label="Attach files" disabled={pending || files.full} onPress={files.pickFiles} />
          </View>
        </>}
        {error ? (
          <Note tone="danger" icon="warning">
            {error}
          </Note>
        ) : (block ?? missing) ? (
          <Note quiet>{(block ?? missing)!}</Note>
        ) : null}
        <Button variant="primary" label={plan ? 'Generate tasks' : type === 'issue' ? 'Start work' : 'Create task'} pending={pending} disabled={block !== null || missing !== null} onPress={() => void create()} />
      </View>
      {picking ? <PickerSheet title="Repository" options={repoOptions} value={repo?.id ?? ''} onChange={setPicked} onClose={() => setPicking(false)} /> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: space[6], paddingVertical: space[6] },
  help: { paddingHorizontal: space[6], paddingTop: space[3] },
  value: { flexGrow: 1, flexShrink: 1, textAlign: 'right' },
  fields: { gap: space[6], paddingHorizontal: space[6] },
  text: { minHeight: 140 },
  attach: { flexDirection: 'row', gap: space[2] },
});
