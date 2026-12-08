import { accepted } from '@craftops/api-client';
import { CHAT_IMAGE, CHAT_LIMITS, RUN_ENDED, chatEntries, chatFilesProblem, runSteps, splitChat, taskRef, toolLabel, type ChatAttachment, type ChatEntry, type ChatMessage, type Run, type Task } from '@craftops/contracts';
import { layout, radius, space } from '@craftops/design-tokens';
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, Alert, Image, KeyboardAvoidingView, ScrollView, StyleSheet, TextInput, View, type ImageSourcePropType } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { StatusStrip } from '@/components/StatusStrip';
import { Button, IconButton, ListPlaceholder, Note, T } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { ROLE_LABELS, formatBytes, formatSyncTime } from '@/lib/format';
import { confirmed } from '@/lib/perform';
import { errorMessage, getActive, useRealtime, useRunLog } from '@/lib/session';
import { useTaskDetail } from '@/lib/task-detail';
import { type, useColors } from '@/lib/theme';

/** A file chosen on this phone, not sent yet. */
interface Picked extends ChatAttachment {
  uri: string;
}

/** One attached file: the picture when it is one and there is a source for it, otherwise its name and size. */
function FileChip({ file, source, onRemove }: { file: ChatAttachment; source?: ImageSourcePropType; onRemove?: () => void }) {
  const c = useColors();
  const picture = source && CHAT_IMAGE.test(file.mime);
  return (
    <View style={[styles.chip, { backgroundColor: c.surfaceRaised, borderColor: c.border }]}>
      <View accessible accessibilityRole={picture ? 'image' : 'text'} accessibilityLabel={`${file.name}, ${formatBytes(file.size)}`} style={styles.chipBody}>
        {picture ? (
          <Image source={source} resizeMode="cover" accessibilityIgnoresInvertColors style={styles.thumb} />
        ) : (
          <>
            <Icon name="file" color={c.textMuted} size={16} />
            <View style={styles.shrink}>
              <T variant="secondary" numberOfLines={1}>
                {file.name}
              </T>
              <T variant="caption" color="textMuted">
                {formatBytes(file.size)}
              </T>
            </View>
          </>
        )}
      </View>
      {onRemove ? <IconButton icon="close" label={`Remove ${file.name}`} onPress={onRemove} /> : null}
    </View>
  );
}

/** One entry of the thread: what an agent reported with the work behind it, a run that ended without a word, or an operator's message. */
function Entry({ entry: { message, run, at } }: { entry: ChatEntry }) {
  const c = useColors();
  if (!message || message.role === 'agent') {
    return (
      <View style={styles.agent}>
        <T variant="caption" color="textMuted">
          {message ? `${message.agent ? ROLE_LABELS[message.agent] : 'Agent'} · ${message.author}` : `${ROLE_LABELS[run!.role]} · ${run!.provider} · ${RUN_ENDED[run!.status]}`} · {formatSyncTime(Date.parse(at), Date.now())}
        </T>
        {run ? <RunWork run={run} /> : null}
        {message ? <T selectable>{message.text}</T> : null}
      </View>
    );
  }
  const { api } = getActive().client;
  // taken by the run that is working, not answered yet
  const reading = message.status === 'queued';
  return (
    <View style={styles.mine}>
      {message.attachments.map((file, index) => (
        <FileChip key={index} file={file} source={api.attachmentSource(message.taskId, message.id, index)} />
      ))}
      {message.text ? (
        <View style={[styles.bubble, { backgroundColor: c.surfaceRaised }]}>
          <T selectable>{message.text}</T>
        </View>
      ) : null}
      <T variant="caption" color="textMuted">
        {reading ? 'Being read · ' : ''}
        {formatSyncTime(Date.parse(at), Date.now())}
      </T>
    </View>
  );
}

const NO_LINES: readonly string[] = [];
/** how close to the end of the thread still counts as being at the end, in points */
const END_SLACK = 80;
/** how much of a working run a phone shows: its latest steps, or the end of a validation's output */
const STEPS_SHOWN = 40;

/** What a run logged: what the agent said and every tool it used, the way a coding agent shows its own work. */
function Steps({ run, lines }: { run: Run; lines: readonly string[] }) {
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
function RunWork({ run }: { run: Run }) {
  const c = useColors();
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
      <Button label={open ? 'Hide what it did' : 'Show what it did'} pending={open && !lines && !error} onPress={toggle} style={styles.start} />
      {open && error ? (
        <Note tone="danger" icon="warning">
          {error}
        </Note>
      ) : null}
      {open && lines ? (
        <View style={[styles.steps, { borderLeftColor: c.border }]}>
          <Steps run={run} lines={lines} />
        </View>
      ) : null}
    </>
  );
}

/** The run that is working, as it happens. */
function Working({ run }: { run: Run }) {
  const c = useColors();
  const log = useRunLog(run.taskId);
  const lines = log?.runId === run.id ? log.lines : NO_LINES;
  return (
    <View style={styles.work}>
      {lines.length > 0 ? (
        <T variant="caption" color="textMuted">
          {ROLE_LABELS[run.role]} · {run.provider} · working now
        </T>
      ) : null}
      <Steps run={run} lines={lines} />
      <View style={styles.working} accessible accessibilityRole="progressbar" accessibilityLabel={`${ROLE_LABELS[run.role]} is working`}>
        <ActivityIndicator size="small" color={c.textMuted} />
        <T variant="secondary" color="textMuted" numberOfLines={2} style={styles.fill}>
          {/* the last step says what it is doing; without steps the run's own last activity does */}
          {ROLE_LABELS[run.role]} is working{lines.length === 0 && run.lastActivity ? ` — ${run.lastActivity}` : '…'}
        </T>
      </View>
    </View>
  );
}

/** The queue of messages nobody has read yet, and the field to write the next one. */
function Controls({ task, waiting, working, block }: { task: Task; waiting: ChatMessage[]; working: boolean; block: string | null }) {
  const c = useColors();
  const { api } = getActive().client;
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Picked[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const empty = !text.trim() && files.length === 0;
  const locked = block !== null || pending !== null;

  /** Runs one server call; the control named `id` shows progress, a failure is shown above the field. */
  const act = async (id: string, call: () => Promise<unknown>) => {
    setPending(id);
    setError(null);
    const failure = await confirmed(call);
    setPending(null);
    setError(failure);
    return failure === null;
  };

  const send = async (now: boolean) => {
    const sent = await act(now ? 'now' : 'send', async () =>
      accepted(await api.sendMessage(task.id, { text: text.trim(), now, attachments: await Promise.all(files.map(async (file) => ({ name: file.name, mime: file.mime, data: await new File(file.uri).base64() }))) })),
    );
    if (!sent) return;
    setText('');
    setFiles([]);
  };

  const attach = (picked: Picked[]) => {
    const next = [...files, ...picked];
    const problem = chatFilesProblem(next);
    if (problem) Alert.alert('These files were not attached', problem);
    else setFiles(next);
  };
  /** Opens a system picker and attaches what was chosen there. */
  const pick = (choose: () => Promise<Picked[]>) => () => void choose().then(attach, (err: unknown) => Alert.alert('The files could not be opened', err instanceof Error ? err.message : undefined));
  const pickPhotos = pick(async () => {
    // quality below 1 re-encodes to JPEG, which every agent can read (a phone's own HEIC is not)
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: CHAT_LIMITS.files - files.length, quality: 0.8 });
    return result.canceled ? [] : result.assets.map((asset) => ({ name: asset.fileName ?? 'photo.jpg', mime: asset.mimeType ?? 'image/jpeg', size: asset.fileSize ?? 0, uri: asset.uri }));
  });
  const pickFiles = pick(async () => {
    const result = await File.pickFileAsync({ multipleFiles: true });
    return result.canceled ? [] : result.result.map((file) => ({ name: file.name, mime: file.type || 'application/octet-stream', size: file.size, uri: file.uri }));
  });
  const full = locked || files.length >= CHAT_LIMITS.files;

  return (
    <View style={[styles.controls, { borderTopColor: c.border }]}>
      {waiting.length > 0 ? (
        <View style={[styles.queue, { borderColor: c.border }]}>
          <View style={styles.queueRow}>
            <T variant="caption" color="textMuted" style={styles.fill}>
              {working ? 'Queued · read when the agent finishes this turn' : 'Queued · an agent picks this up next'}
            </T>
            {working ? <Button label="Send now" hint="Stops the agent's current turn so it reads the queued messages at once." pending={pending === 'queue'} disabled={locked} onPress={() => void act('queue', async () => accepted(await api.sendQueuedNow(task.id)))} /> : null}
          </View>
          {waiting.map((message) => (
            <View key={message.id} style={styles.queueRow}>
              <T numberOfLines={2} style={styles.fill}>
                {message.text || `${message.attachments.length} files`}
              </T>
              <IconButton icon="close" label="Remove from the queue" pending={pending === message.id} disabled={locked} onPress={() => void act(message.id, async () => accepted(await api.removeMessage(task.id, message.id)))} />
            </View>
          ))}
        </View>
      ) : null}
      {error ? (
        <Note tone="danger" icon="warning">
          {error}
        </Note>
      ) : block ? (
        <Note>{block}</Note>
      ) : null}
      {files.length > 0 ? (
        <View style={styles.files}>
          {files.map((file) => (
            <FileChip key={file.uri} file={file} source={{ uri: file.uri }} onRemove={() => setFiles(files.filter((other) => other !== file))} />
          ))}
        </View>
      ) : null}
      <View style={styles.composer}>
        {/* two plain buttons, not a sheet: a system picker cannot open while a sheet is still closing */}
        <IconButton icon="photo" label="Attach photos" disabled={full} onPress={pickPhotos} />
        <IconButton icon="attach" label="Attach files" disabled={full} onPress={pickFiles} />
        <TextInput
          accessibilityLabel="Message to the agent"
          placeholder={working ? 'Write to the agent — read when its turn ends' : 'Write to the agent'}
          placeholderTextColor={c.textFaint}
          selectionColor={c.accent}
          value={text}
          onChangeText={setText}
          maxLength={CHAT_LIMITS.textChars}
          multiline
          style={[type.body, styles.field, { color: c.text, backgroundColor: c.surfaceRaised, borderColor: c.borderStrong }]}
        />
        <IconButton filled icon="send" label={working ? 'Add to the queue' : 'Send'} hint={working ? 'The agent reads it when its current turn ends.' : undefined} pending={pending === 'send'} disabled={locked || empty} onPress={() => void send(false)} />
      </View>
      {working && !empty ? <Button label="Send now instead" hint="Stops the agent's current turn so it reads this at once." pending={pending === 'now'} disabled={locked} onPress={() => void send(true)} /> : null}
    </View>
  );
}

export default function ChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const c = useColors();
  const { live, task, detail, loadError, load } = useTaskDetail(id);
  const running = useRealtime((s) => s.snapshot?.runs.find((run) => run.taskId === id && run.status === 'running') ?? null);
  // where this screen starts below the header: the keyboard padding is measured from the top of the window
  const root = useRef<ComponentRef<typeof View>>(null);
  const [top, setTop] = useState(0);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const atEnd = useRef(true);

  if (!task || !detail) {
    return (
      <View style={styles.fill}>
        <StatusStrip />
        <ListPlaceholder phase={loadError ? 'error' : live ? 'loading' : 'ready'} error={loadError} onRetry={() => void load()} title="The chat loads from the server and is not available offline." />
      </View>
    );
  }

  const { thread, waiting } = splitChat(detail.messages, running?.id);
  const entries = chatEntries(thread, detail.runs, detail.runLogs);
  // The view opens at the newest entry and follows it while the reader is at the end; it stays put while they read further up.
  const follow = () => {
    if (atEnd.current) list.current?.scrollToEnd({ animated: false });
  };
  return (
    <View ref={root} style={styles.fill} onLayout={() => root.current?.measureInWindow((_x, y) => setTop(y))}>
      <Stack.Screen options={{ title: `Chat · ${taskRef(task)}` }} />
      <KeyboardAvoidingView style={styles.fill} behavior="padding" keyboardVerticalOffset={top}>
        <StatusStrip />
        {entries.length === 0 && !running ? (
          <View style={styles.empty}>
            <T variant="secondary" color="textMuted" style={styles.center}>
              {detail.chatClosed ?? 'Write to the agent to add details, change direction or ask for more work. It answers here.'}
            </T>
          </View>
        ) : (
          // a plain scroll view, as the task screen has: a thread is a few dozen entries, and their steps stay closed until asked for
          <ScrollView
            ref={list}
            onContentSizeChange={follow}
            onLayout={follow}
            onScroll={({ nativeEvent: { contentSize, contentOffset, layoutMeasurement } }) => {
              atEnd.current = contentSize.height - contentOffset.y - layoutMeasurement.height < END_SLACK;
            }}
            scrollEventThrottle={64}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.thread}
          >
            {entries.map((entry) => (
              <Entry key={entry.key} entry={entry} />
            ))}
            {running ? <Working run={running} /> : null}
          </ScrollView>
        )}
        <SafeAreaView edges={['bottom', 'left', 'right']} style={{ backgroundColor: c.bg }}>
          {detail.chatClosed ? (
            entries.length > 0 || running ? (
              <View style={[styles.controls, { borderTopColor: c.border }]}>
                <Note quiet>{detail.chatClosed}</Note>
              </View>
            ) : null
          ) : (
            <Controls task={task} waiting={waiting} working={running !== null} block={controlBlock(getActive().session.device.role, live)} />
          )}
        </SafeAreaView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  center: { textAlign: 'center' },
  empty: { flex: 1, justifyContent: 'center', paddingHorizontal: space[9] },
  thread: { gap: space[6], paddingHorizontal: space[6], paddingVertical: space[6] },
  agent: { gap: space[2] },
  mine: { alignItems: 'flex-end', gap: space[2], paddingLeft: space[10] },
  bubble: { paddingHorizontal: space[5], paddingVertical: space[4], borderRadius: radius.lg },
  working: { flexDirection: 'row', alignItems: 'center', gap: space[4] },
  work: { gap: space[4] },
  steps: { gap: space[4], paddingLeft: space[5], borderLeftWidth: StyleSheet.hairlineWidth },
  start: { alignSelf: 'flex-start' },
  tool: { flexDirection: 'row', alignItems: 'baseline', gap: space[3] },
  output: { paddingHorizontal: space[5], paddingVertical: space[4], borderRadius: radius.md },
  chip: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, overflow: 'hidden' },
  chipBody: { flexDirection: 'row', alignItems: 'center', gap: space[3], flexShrink: 1, minHeight: layout.touchTarget, paddingHorizontal: space[4] },
  thumb: { width: 96, height: 72, marginHorizontal: -space[4] },
  controls: { gap: space[4], paddingHorizontal: space[5], paddingVertical: space[4], borderTopWidth: StyleSheet.hairlineWidth },
  queue: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingLeft: space[5], paddingRight: space[2], paddingVertical: space[2] },
  queueRow: { flexDirection: 'row', alignItems: 'center', gap: space[4], minHeight: layout.touchTarget },
  files: { flexDirection: 'row', flexWrap: 'wrap', gap: space[3] },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space[2] },
  field: { flex: 1, minHeight: layout.touchTarget, maxHeight: 160, paddingHorizontal: space[5], paddingVertical: space[4], borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg },
});
