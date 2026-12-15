import { accepted } from '@craftops/api-client';
import { CHAT_LIMITS, isTerminal, NEW_TASK_HELP, NEW_TASK_LABELS, NEW_TASK_TYPES, PLAN_HELP, PLAN_INPUT, PLAN_PLACEHOLDER, type NewTaskType } from '@craftops/contracts';
import { Paperclip, Plus, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSession } from '../app/session';
import { useAction, useGate, useRepoNames, useRepos, useTasks } from '../app/store';
import { ActionError, Button, IconButton, Select, TextArea, TextField, type SelectOption } from '../ui';
import { FileTray, useFiles } from './TaskChat';

/**
 * Work the user asks for in their own words, in the pane a task's detail opens in. A feature or a bug fix becomes a task
 * that starts at once; an open issue is sent to work. What is written here is the first message of the task's chat.
 */
export function NewTask({ repoId, draft, planning, onClose, onCreated }: { repoId: string; planning?: boolean; draft?: { title: string; text: string } | null; onClose: () => void; onCreated: (taskId: string) => void }) {
  const { api } = useSession().client;
  const repos = useRepos();
  const repoNames = useRepoNames();
  const tasks = useTasks();
  const gate = useGate('operator');
  const action = useAction();
  const files = useFiles();

  const repoOptions = useMemo<SelectOption[]>(() => repos.filter((r) => r.enabled).map((r) => ({ value: r.id, label: repoNames.get(r.id) ?? r.id })), [repos, repoNames]);
  const [type, setType] = useState<NewTaskType>(planning ? 'plan' : 'feature');
  const [goal, setGoal] = useState('');
  const plan = type === 'plan';
  // the repository the list is filtered to, or the only one there is
  const [picked, setPicked] = useState(repoId);
  const repo = repoOptions.some((o) => o.value === picked) ? picked : repoOptions.length === 1 ? repoOptions[0]!.value : '';
  const [title, setTitle] = useState(draft?.title ?? '');
  const [issue, setIssue] = useState('');
  const [text, setText] = useState(draft?.text ?? '');

  const issueOptions = useMemo<SelectOption[]>(
    () => (type === 'issue' ? tasks.filter((t) => t.repoId === repo && t.kind === 'issue' && !isTerminal(t.state)).sort((a, b) => b.number - a.number).map((t) => ({ value: String(t.number), label: `#${t.number} ${t.title}` })) : []),
    [type, tasks, repo],
  );
  const number = issueOptions.some((o) => o.value === issue) ? Number(issue) : null;
  const missing = !repoOptions.length ? 'Enable a repository first' : !repo ? 'Pick a repository' : plan ? (goal.trim() ? null : 'Describe your goal') : type === 'issue' ? (number === null ? 'Pick an issue' : null) : title.trim() ? null : 'Give the task a title';

  const create = async () => {
    if (missing || action.pending || gate) return;
    const made = await action.run('create', async () => accepted(await api.createTask(plan ? { repoId: repo, type: 'plan', text: goal.trim() } : { repoId: repo, type, title, issue: number, text: text.trim(), attachments: await files.encoded() })));
    if (made) onCreated(made.taskId);
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4">
        <h2 className="min-w-0 flex-1 truncate text-md font-semibold">{draft ? 'Review roadmap update' : 'New task'}</h2>
        <IconButton label="Close" onClick={onClose}>
          <X size={15} aria-hidden />
        </IconButton>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        <div className="flex flex-col gap-1">
          <span id="new-task-type" className="text-sm font-medium text-muted">
            Type
          </span>
          <span role="group" aria-labelledby="new-task-type" className="flex flex-wrap gap-1">
            {NEW_TASK_TYPES.map((value) => (
              <Button key={value} variant={type === value ? 'secondary' : 'ghost'} aria-pressed={type === value} onClick={() => setType(value)}>
                {NEW_TASK_LABELS[value]}
              </Button>
            ))}
          </span>
          <p className="text-sm text-muted">{NEW_TASK_HELP[type]}</p>
        </div>
        {repoOptions.length ? (
          <Select searchable label="Repository" value={repo} onChange={setPicked} options={repoOptions} />
        ) : (
          <p className="text-muted">No repository is enabled yet. Enable one in Repositories, then come back.</p>
        )}
        {plan ? (
          <TextArea label={PLAN_INPUT} description={PLAN_HELP} placeholder={PLAN_PLACEHOLDER} autoFocus
            value={goal} onChange={setGoal} maxLength={CHAT_LIMITS.textChars} rows={9} className="min-h-36 flex-1" />
        ) : type === 'issue' ? (
          issueOptions.length ? (
            <Select searchable label="Issue" value={number === null ? '' : issue} onChange={setIssue} options={issueOptions} />
          ) : (
            <p className="text-muted">{repo ? 'This repository has no open issue in the task list.' : 'Pick a repository to see its open issues.'}</p>
          )
        ) : (
          <TextField label="Title" value={title} onChange={setTitle} maxLength={200} autoFocus placeholder={type === 'fix' ? 'What is wrong' : 'What to build'} />
        )}
        {!plan && <div {...files.drop} className="flex min-h-40 flex-1 flex-col gap-2">
          <TextArea
            label={type === 'issue' ? 'Instructions (optional)' : 'Instructions'}
            description="The first message of the task’s chat. Paste or drop photos and files here."
            value={text}
            onChange={setText}
            onPaste={files.onPaste}
            maxLength={CHAT_LIMITS.textChars}
            rows={8}
            className="flex-1"
            placeholder={type === 'fix' ? 'What happens, what should happen, and how to see it' : type === 'issue' ? 'Anything the issue does not say' : 'What it does, where it belongs, and how to tell it is done'}
          />
          <FileTray files={files} />
        </div>}
      </div>
      <footer className="flex shrink-0 flex-col gap-1.5 border-t border-line px-4 py-3">
        <div className="flex items-center gap-2">
          {!plan && files.input}
          {!plan && <IconButton label="Attach files" onClick={files.open}>
            <Paperclip size={15} aria-hidden />
          </IconButton>}
          <span className="min-w-0 flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" icon={<Plus size={14} aria-hidden />} pending={action.pending === 'create'} disabledReason={gate ?? missing}>
            {plan ? 'Generate tasks' : type === 'issue' ? 'Start work' : 'Create task'}
          </Button>
        </div>
        <ActionError error={action.error} />
      </footer>
    </form>
  );
}
