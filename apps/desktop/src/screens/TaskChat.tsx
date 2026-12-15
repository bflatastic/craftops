import { accepted } from '@craftops/api-client';
import { CHAT_IMAGE, CHAT_LIMITS, RUN_ENDED, SEND_FIXES_NOTE, canSendFixes, chatEntries, chatFilesProblem, choiceAnswer, fixTargets, openChoices, runSteps, splitChat, suggestedFixTarget, taskRef, toolLabel, type ChatAttachment, type ChatChoice, type ChatEntry, type ChatMessage, type Run, type Task, type TaskDetail } from '@craftops/contracts';
import { ArrowUp, ChevronDown, ChevronRight, FileText, GitPullRequestArrow, Loader, Paperclip, X, Zap } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { navigate, relatedTaskPath, useHashPath, useHashSearch, WORKSPACE_PATH, workspaceTaskPath } from '../app/router';
import { runDuration } from '../app/RunStatus';
import { useSession, type Session } from '../app/session';
import { useAction, useGate, useQuery, useRepoNames, useRunLog, useRunningRun, useTasks } from '../app/store';
import { formatBytes, shortSha } from '../lib/format';
import { ROLE_LABEL } from '../lib/tasks';
import { ActionError, Button, cn, ConfirmDialog, DataState, ExternalLink, IconButton, Markdown, RelativeTime, Select, toast } from '../ui';

/** An address for a file kept in memory, released when the file or the component goes away. */
function useObjectUrl(blob: Blob | undefined) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) return;
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return url;
}

/** The file's content as base64, without the `data:` prefix. */
const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.readAsDataURL(file);
  });

/* ───────────── attachments ───────────── */

/** One attached file: a picture when it is one and its bytes are at hand, otherwise its name and size. */
function FileChip({ file, blob, onRemove }: { file: ChatAttachment; blob: Blob | undefined; onRemove?: () => void }) {
  const url = useObjectUrl(CHAT_IMAGE.test(file.mime) ? blob : undefined);
  return (
    <span title={`${file.name} · ${formatBytes(file.size)}`} className="relative inline-flex h-12 max-w-48 shrink-0 items-center gap-2 overflow-hidden rounded-md border border-line bg-raised">
      {url ? (
        <img src={url} alt={file.name} className="h-full w-16 object-cover" />
      ) : (
        <span className="flex min-w-0 items-center gap-2 px-2">
          <FileText size={15} aria-hidden className="shrink-0 text-muted" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm">{file.name}</span>
            <span className="text-xs text-muted">{formatBytes(file.size)}</span>
          </span>
        </span>
      )}
      {onRemove && (
        <IconButton label={`Remove ${file.name}`} variant="secondary" onClick={onRemove} className={cn('size-5! rounded-full!', url ? 'absolute top-0.5 right-0.5' : 'mr-1.5')}>
          <X size={12} aria-hidden />
        </IconButton>
      )}
    </span>
  );
}

/** Files picked, pasted or dropped for a message that is not sent yet. Shared by the chat's composer and a new task. */
export function useFiles() {
  const [files, setFiles] = useState<readonly File[]>([]);
  return useAttachments(files, setFiles);
}

function useAttachments(files: readonly File[], setFiles: (files: readonly File[]) => void) {
  const picker = useRef<HTMLInputElement>(null);
  const attach = (incoming: readonly File[]) => {
    if (!incoming.length) return;
    const next = [...files, ...incoming];
    const problem = chatFilesProblem(next);
    if (problem) toast.error('These files were not attached', problem);
    else setFiles(next);
  };
  return {
    files,
    clear: () => setFiles([]),
    remove: (file: File) => setFiles(files.filter((x) => x !== file)),
    /** as the server takes them */
    encoded: () => Promise.all(files.map(async (f) => ({ name: f.name, mime: f.type || 'application/octet-stream', data: await base64(f) }))),
    open: () => picker.current?.click(),
    /** for the text box: a pasted file is attached, pasted text is left to the box */
    onPaste: (e: ClipboardEvent) => {
      if (!e.clipboardData.files.length) return;
      e.preventDefault();
      attach([...e.clipboardData.files]);
    },
    /** for the box files are dropped on */
    drop: {
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        attach([...e.dataTransfer.files]);
      },
      onDragOver: (e: DragEvent) => e.preventDefault(),
    },
    /** the hidden file input `open` clicks */
    input: (
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          attach([...(e.target.files ?? [])]);
          // so picking the same file again is a change
          e.target.value = '';
        }}
      />
    ),
  };
}

/** The files of `useFiles`, each removable. */
export function FileTray({ files }: { files: Pick<ReturnType<typeof useFiles>, 'files' | 'remove'> }) {
  if (!files.files.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {files.files.map((f, i) => (
        <FileChip key={`${f.name}:${f.lastModified}:${i}`} file={{ name: f.name, mime: f.type, size: f.size }} blob={f} onRemove={() => files.remove(f)} />
      ))}
    </div>
  );
}

/** A picture of a sent message, fetched from the server: small in the thread, its own size on a click. Other files show their name only: the sender has them. */
function SentImage({ message, index }: { message: ChatMessage; index: number }) {
  const query = useQuery((api) => api.attachment(message.taskId, message.id, index), [message.taskId, message.id, index]);
  const url = useObjectUrl(query.data);
  const [large, setLarge] = useState(false);
  const file = message.attachments[index]!;
  if (!url) return <FileChip file={file} blob={undefined} />;
  return (
    <button type="button" aria-pressed={large} aria-label={`${large ? 'Shrink' : 'Enlarge'} ${file.name}`} title={`${file.name} · ${formatBytes(file.size)}`} onClick={() => setLarge(!large)} className={cn('focus-inset max-w-full overflow-hidden rounded-lg border border-line', large ? 'cursor-zoom-out' : 'cursor-zoom-in')}>
      <img src={url} alt={file.name} className={cn('block max-w-full object-contain', !large && 'max-h-40')} />
    </button>
  );
}

const Files = ({ message }: { message: ChatMessage }) =>
  message.attachments.length ? (
    <span className="flex flex-wrap justify-end gap-1.5">
      {message.attachments.map((file, i) => (CHAT_IMAGE.test(file.mime) ? <SentImage key={i} message={message} index={i} /> : <FileChip key={i} file={file} blob={undefined} />))}
    </span>
  ) : null;

/* ───────────── thread ───────────── */

/** One entry of the thread: what an agent reported with the work behind it, a run that ended without a word, or an operator's message. */
const Entry = memo(function Entry({ entry: { message, run }, repo }: { entry: ChatEntry; repo: string | undefined }) {
  if (!message || message.role === 'agent') {
    return (
      <li className="flex flex-col gap-1">
        <span className="text-sm text-muted">
          {message ? `${message.agent ? ROLE_LABEL[message.agent] : 'Agent'} · ${message.author}` : `${ROLE_LABEL[run!.role]} · ${run!.provider} · ${RUN_ENDED[run!.status]}`} · <RelativeTime iso={message?.createdAt ?? run!.endedAt} />
        </span>
        {run && <RunWork run={run} />}
        {message && <Markdown repo={repo}>{message.text}</Markdown>}
      </li>
    );
  }
  // taken by the run that is working, not answered yet
  const reading = message.status === 'queued';
  return (
    <li className="flex max-w-[88%] flex-col items-end gap-1 self-end">
      <Files message={message} />
      {message.text && <p className="max-w-full whitespace-pre-wrap break-words rounded-[16px] bg-accent-subtle px-3.5 py-2 leading-relaxed">{message.text}</p>}
      <span className="text-xs text-muted">
        {reading ? 'Being read · ' : ''}
        <RelativeTime iso={message.createdAt} />
      </span>
    </li>
  );
});

/* ───────────── a question with courses to choose from ───────────── */

/** The courses an agent's question offers, under the question: one is picked and sent back as the operator's answer, which starts the task again. */
function Choices({ task, choices, disabledReason }: { task: Task; choices: readonly ChatChoice[]; disabledReason: string | null }) {
  const { api } = useSession().client;
  const action = useAction();
  const [picked, setPicked] = useState<ChatChoice | null>(null);
  return (
    <section aria-label="Choose how to go on" className="flex flex-col gap-2 rounded-lg border border-line-strong p-2.5">
      <div role="group" aria-label="Courses" className="flex flex-col gap-1.5">
        {choices.map((choice, i) => (
          <button
            key={i}
            type="button"
            aria-pressed={picked === choice}
            onClick={() => setPicked(choice)}
            className={cn('focus-inset flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left', picked === choice ? 'border-accent bg-accent-subtle' : 'border-line hover:bg-raised')}
          >
            <span className="font-medium">{choice.label}</span>
            {choice.description && <span className="text-sm text-muted">{choice.description}</span>}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-sm text-muted">Or answer in your own words below.</span>
        <Button variant="primary" disabled={!picked} pending={action.pending === 'choice'} disabledReason={disabledReason} onClick={() => picked && void action.run('choice', async () => accepted(await api.sendMessage(task.id, { text: choiceAnswer(picked) })))}>
          Send answer
        </Button>
      </div>
      <ActionError error={action.error} />
    </section>
  );
}

/** The operator chooses a reviewed PR. A number in the conversation is only a suggestion. */
function SendFixes({ task, messages, disabledReason }: { task: Task; messages: readonly ChatMessage[]; disabledReason: string | null }) {
  const { api } = useSession().client;
  const [path] = useHashPath();
  const search = useHashSearch();
  const tasks = useTasks();
  const targets = useMemo(() => fixTargets(task, tasks), [task, tasks]);
  const [picked, setPicked] = useState<string>();
  const [asking, setAsking] = useState<{ source: Task; target: Task } | null>(null);
  if (!targets.length && !asking) return null;
  const selected = picked ? targets.find((t) => t.id === picked) : suggestedFixTarget(targets, messages);

  return (
    <section aria-label="Send fixes to an existing pull request" className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
      <Select
        inline searchable label="Existing PR" className="min-w-36 flex-1"
        value={selected?.id ?? ''}
        options={targets.map((pr) => ({ value: pr.id, label: `#${pr.number} ${pr.title}` }))}
        onChange={setPicked}
      />
      <Button
        icon={<GitPullRequestArrow size={14} aria-hidden />}
        disabledReason={disabledReason ?? (selected ? null : 'Choose a pull request first')}
        onClick={() => selected && setAsking({ source: task, target: selected })}
      >
        Send fixes to PR
      </Button>
      {asking && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setAsking(null)}
          title={`Send fixes from ${taskRef(asking.source)} to PR #${asking.target.number}?`}
          description={
            <div className="flex flex-col gap-2">
              <p className="break-words font-medium text-fg">{asking.target.title}</p>
              <p className="break-words text-sm">@{asking.target.author} · {asking.target.branch} · {shortSha(asking.target.headSha)}</p>
              <ExternalLink url={asking.target.url} className="self-start">View PR #{asking.target.number} on GitHub</ExternalLink>
              <p>{SEND_FIXES_NOTE}</p>
            </div>
          }
          confirmLabel={`Send to PR #${asking.target.number}`}
          onConfirm={async () => {
            if (disabledReason) throw new Error(disabledReason);
            // Never switch the operator's confirmed revisions when a live update moves either branch.
            const { source, target } = asking;
            if (!source.headSha || !target.headSha || source.headSha !== task.headSha || !targets.some((pr) => pr.id === target.id && pr.headSha === target.headSha)) {
              throw new Error('The task or pull request changed. Cancel and check the latest work before sending.');
            }
            const result = accepted(await api.sendFixes(source.id, { targetTaskId: target.id, sourceHeadSha: source.headSha, targetHeadSha: target.headSha }));
            toast.success(`Fixes queued for PR #${target.number}`);
            navigate(path === WORKSPACE_PATH ? workspaceTaskPath(result.taskId, search) : relatedTaskPath(result.taskId, source.id, search));
          }}
        />
      )}
    </section>
  );
}

/* ───────────── the run at work ───────────── */

const NO_LINES: readonly string[] = [];
/** how much of a validation's output the chat shows; the Logs tab has the rest */
const OUTPUT_LINES = 30;

/** One thing a working agent did: a tool it used (`tool` names it, `text` says on what), or something it said. */
const Step = memo(function Step({ tool, text }: { tool: string | null; text: string }) {
  if (tool === null) return <li className="whitespace-pre-wrap break-words leading-relaxed">{text}</li>;
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-sm text-muted">
      <span aria-hidden className="size-1.5 shrink-0 -translate-y-px rounded-full bg-current opacity-60" />
      <span className="shrink-0 font-medium">{toolLabel(tool)}</span>
      <span className="min-w-0 truncate font-mono" title={text}>
        {text}
      </span>
    </li>
  );
});

/** What a run logged: what the agent said and every tool it used, the way a coding agent shows its own work. */
const Steps = memo(function Steps({ run, lines, fullOutput }: { run: Run; lines: readonly string[]; fullOutput?: boolean }) {
  // a validation run prints what the repository's own commands print: shown as it is
  const output = run.role === 'validate';
  const steps = useMemo(() => (output ? [] : runSteps(lines)), [output, lines]);
  if (!lines.length) return null;
  if (output) return <pre className="max-h-64 overflow-auto rounded-md bg-raised px-3 py-2 font-mono text-sm">{(fullOutput ? lines : lines.slice(-OUTPUT_LINES)).join('\n')}</pre>;
  return (
    <ol className="flex flex-col gap-2">
      {steps.map((step, i) => (
        // steps are only ever added at the end, so the position is the identity
        <Step key={i} tool={step.kind === 'tool' ? step.name : null} text={step.kind === 'tool' ? step.summary : step.text} />
      ))}
    </ol>
  );
});

/** The steps of a finished run, read from the server when they are opened. */
export function KeptSteps({ run, fullOutput }: { run: Run; fullOutput?: boolean }) {
  const query = useQuery((api) => api.runLog(run.taskId, run.id), [run.taskId, run.id]);
  return (
    <div className="border-l border-line pl-3">
      <DataState query={query} rows={3}>
        {(lines) => lines.length ? <Steps run={run} lines={lines} fullOutput={fullOutput} /> : <p className="text-muted">No output recorded.</p>}
      </DataState>
    </div>
  );
}

/** A finished run in the thread: closed until asked for, so a long task stays readable. */
function RunWork({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-inset flex min-h-6 items-center gap-1.5 self-start rounded-md pr-1.5 text-sm text-muted hover:bg-raised">
        <Chevron size={14} aria-hidden className="shrink-0 text-faint" />
        {open ? 'Hide' : 'Show'} what it did · {runDuration(run)}
      </button>
      {open && <KeptSteps run={run} />}
    </>
  );
}

/** The run that is working, as it happens. */
function Working({ run }: { run: Run }) {
  const log = useRunLog(run.taskId);
  const lines = log?.runId === run.id ? log.lines : NO_LINES;
  return (
    <section aria-label={`${ROLE_LABEL[run.role]} agent at work`} className="flex flex-col gap-2">
      {!!lines.length && (
        <span className="text-sm text-muted">
          {ROLE_LABEL[run.role]} · {run.provider} · working now
        </span>
      )}
      <Steps run={run} lines={lines} />
      <p role="status" className="flex items-center gap-2 text-muted">
        <Loader size={14} aria-hidden className="shrink-0 animate-spin" />
        <span className="min-w-0 truncate">
          {/* the last step says what it is doing; without steps the run's own last activity does */}
          {ROLE_LABEL[run.role]} agent is working{!lines.length && run.lastActivity ? ` — ${run.lastActivity}` : '…'}
        </span>
      </p>
    </section>
  );
}

/* ───────────── composer ───────────── */

// Switching nodes or tabs unmounts the composer. Keep unsent messages and in-flight sends per
// task for this pairing only. Files and text never need to be written to disk.
type Draft = { text: string; files: readonly File[]; sending: 'now' | 'send' | null };
const emptyDraft: Draft = { text: '', files: [], sending: null };
const drafts = new WeakMap<Session, Map<string, ReturnType<typeof createDraft>>>();

function createDraft() {
  let value = emptyDraft;
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(change: Partial<Draft>) {
      value = { ...value, ...change };
      for (const notify of listeners) notify();
    },
  };
}

function draftFor(session: Session, id: string) {
  let tasks = drafts.get(session);
  if (!tasks) drafts.set(session, (tasks = new Map()));
  let draft = tasks.get(id);
  if (!draft) tasks.set(id, (draft = createDraft()));
  return draft;
}

function Composer({ task, working, disabledReason }: { task: Task; working: boolean; disabledReason: string | null }) {
  const session = useSession();
  const action = useAction();
  const draft = draftFor(session, task.id);
  const { text, files: attached, sending } = useSyncExternalStore(draft.subscribe, draft.read);
  const files = useAttachments(attached, (next) => !draft.read().sending && draft.update({ files: next }));
  const empty = !text.trim() && !files.files.length;

  const send = async (now: boolean) => {
    if (empty || draft.read().sending || disabledReason) return;
    const intent = now ? 'now' : 'send';
    draft.update({ sending: intent });
    const sent = await action.run(intent, async () => accepted(await session.client.api.sendMessage(task.id, { text: text.trim(), now, attachments: await files.encoded() })));
    draft.update(sent ? emptyDraft : { sending: null });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void send(working && (e.ctrlKey || e.metaKey));
  };

  return (
    <div className="shrink-0 px-4 pb-3">
      <div {...files.drop} className="flex flex-col gap-2 rounded-lg border border-faint bg-raised p-2 focus-within:border-muted">
        <FileTray files={files} />
        <textarea
          aria-label="Message to the agent"
          placeholder={working ? 'Queue instructions for the next turn' : 'Write to the agent'}
          value={text}
          readOnly={!!sending}
          maxLength={CHAT_LIMITS.textChars}
          onChange={(e) => draft.update({ text: e.target.value })}
          onKeyDown={onKeyDown}
          onPaste={files.onPaste}
          rows={1}
          className="field-sizing-content max-h-48 min-h-6 resize-none bg-transparent px-1 leading-relaxed outline-none placeholder:text-muted"
        />
        <div className="flex items-center gap-1.5">
          {files.input}
          <IconButton label="Attach files" disabled={!!sending} onClick={files.open}>
            <Paperclip size={15} aria-hidden />
          </IconButton>
          <span className="min-w-0 flex-1 truncate text-xs text-muted">Paste or drop photos and files here</span>
          {working && (
            <Button variant="ghost" icon={<Zap size={14} aria-hidden />} title="Stop this turn and read the message now" disabled={empty || !!sending} pending={sending === 'now'} disabledReason={disabledReason} onClick={() => void send(true)}>
              Send now
            </Button>
          )}
          <Button variant="primary" icon={<ArrowUp size={14} aria-hidden />} disabled={empty || !!sending} pending={sending === 'send'} disabledReason={disabledReason} onClick={() => void send(false)}>
            {working ? 'Queue' : 'Send'}
          </Button>
        </div>
      </div>
      <ActionError error={action.error} className="pt-1.5" />
    </div>
  );
}

/* ───────────── queue ───────────── */

function Queue({ task, messages, working, disabledReason }: { task: Task; messages: readonly ChatMessage[]; working: boolean; disabledReason: string | null }) {
  const { api } = useSession().client;
  const action = useAction();
  return (
    <section aria-label="Queued messages" className="mx-4 mb-2 shrink-0 rounded-lg border border-line">
      <div className="flex min-h-8 items-center gap-2 border-b border-line pr-1 pl-3 text-sm text-muted">
        <span className="min-w-0 flex-1 truncate">{working ? 'Queued · read when the agent finishes this turn' : 'Queued · an agent picks this up next'}</span>
        {working && (
          <Button variant="ghost" icon={<Zap size={14} aria-hidden />} pending={action.pending === 'now'} disabledReason={disabledReason} onClick={() => void action.run('now', async () => accepted(await api.sendQueuedNow(task.id)))}>
            Send now
          </Button>
        )}
      </div>
      <ul className="max-h-32 divide-y divide-line overflow-y-auto">
        {messages.map((m) => (
          <li key={m.id} className="flex min-h-8 items-center gap-2 pr-1 pl-3">
            <span className="min-w-0 flex-1 truncate" title={m.text}>
              {m.text || <span className="text-muted">No text</span>}
            </span>
            {!!m.attachments.length && (
              <span className="flex shrink-0 items-center gap-1 text-sm text-muted">
                <Paperclip size={12} aria-hidden />
                {m.attachments.length}
              </span>
            )}
            <IconButton label="Remove from the queue" disabled={action.pending === m.id} disabledReason={disabledReason} onClick={() => void action.run(m.id, async () => accepted(await api.removeMessage(task.id, m.id)))}>
              <X size={14} aria-hidden />
            </IconButton>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ───────────── tab ───────────── */

export function TaskChat({ task, detail }: { task: Task; detail: TaskDetail }) {
  const running = useRunningRun(task.id);
  const gate = useGate('operator');
  const runningId = running?.id;
  const repo = useRepoNames().get(task.repoId);
  const choices = openChoices(task, detail.messages);
  const { thread, waiting } = useMemo(() => {
    const split = splitChat(detail.messages, runningId);
    return { thread: chatEntries(split.thread, detail.runs, detail.runLogs), waiting: split.waiting };
  }, [detail.messages, detail.runs, detail.runLogs, runningId]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* reversed column: the view starts at the newest message and stays there as messages arrive, without measuring */}
      <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto">
        {/* at least as tall as the view: a short thread starts at the top, the empty hint sits in the middle. Never shrunk: a taller thread must overflow upwards, where this view scrolls */}
        <div className="flex min-h-full shrink-0 flex-col gap-4 px-4 py-4">
          {!thread.length && !running && <p className="m-auto max-w-80 text-center text-muted">{detail.chatClosed ?? 'Write to the agent to add details, change direction or ask for more work. It answers here.'}</p>}
          {!!thread.length && (
            <ul aria-label="Chat" className="flex flex-col gap-4">
              {thread.map((entry) => (
                <Entry key={entry.key} entry={entry} repo={repo} />
              ))}
            </ul>
          )}
          {!!choices.length && !detail.chatClosed && <Choices task={task} choices={choices} disabledReason={gate} />}
          {!running && !detail.chatClosed && canSendFixes(task) && <SendFixes key={task.id} task={task} messages={detail.messages} disabledReason={gate} />}
          {running && <Working run={running} />}
        </div>
      </div>
      {!!waiting.length && <Queue task={task} messages={waiting} working={!!running} disabledReason={gate} />}
      {detail.chatClosed ? thread.length || running ? <p className="shrink-0 border-t border-line px-4 py-2.5 text-muted">{detail.chatClosed}</p> : null : <Composer task={task} working={!!running} disabledReason={gate} />}
    </div>
  );
}
