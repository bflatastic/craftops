import { ApiRequestError } from '@craftops/api-client';
import { HARD_RULE_ITEMS, RULE_FILE_LIMITS, RULE_FILE_SCOPE_LABELS, getAt, humanize, isMap, isPreference, newRuleFile, optionsFor, parseDraft, policySections, providerFor, ruleFilesHelp, ruleFilesProblem, setField, structuredYaml, toDraft, toYaml, type FieldDef, type PolicyDocument, type PolicyValidation, type PolicyVersion, type RuleFile, type RuleFileScope } from '@craftops/contracts';
import { CircleCheck, CircleX, Info, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { memo, useCallback, useMemo, useState } from 'react';
import { useSession } from '../app/session';
import { useAction, useGate, useQuery, useRepos } from '../app/store';
import {
  ActionError,
  Badge,
  Button,
  ConfirmDialog,
  DataState,
  DefList,
  EmptyState,
  ErrorState,
  IconButton,
  Mono,
  Page,
  Popover,
  RelativeTime,
  ROW,
  Rows,
  Section,
  Select,
  SkeletonRows,
  Strip,
  Switch,
  TabPanel,
  Tabs,
  TextArea,
  TextField,
  VirtualList,
  cn,
  type TabDef,
} from '../ui';

/* ───────────── one setting ───────────── */

interface SettingProps {
  def: FieldDef;
  value: unknown;
  /** server validation messages for this path */
  issue: string | null;
  disabled: boolean;
  /** for a role's model: the provider picked for that role, which decides the models offered */
  provider?: string;
  onChange: (path: string[], value: unknown) => void;
  onValidity: (id: string, valid: boolean) => void;
}

const Setting = memo(function Setting({ def, value, issue, disabled, provider, onChange, onValidity }: SettingProps) {
  const [draft, setDraft] = useState(() => toDraft(def.kind, value));
  const [parseError, setParseError] = useState<string | null>(null);
  const error = parseError ?? issue;
  const enforced = !isPreference(def.id);

  const edit = (text: string) => {
    setDraft(text);
    const parsed = parseDraft(def, text);
    setParseError(parsed.error);
    onValidity(def.id, parsed.error === null);
    // an unparsable draft never reaches the document
    if (parsed.error === null) onChange(def.path, parsed.value);
  };

  const description = (
    <>
      {def.description}{' '}
      <Badge className="align-middle">
        {enforced && <ShieldCheck size={12} aria-hidden />}
        {enforced ? 'Enforced' : 'Preference'}
      </Badge>
    </>
  );
  // Switch and Select carry their own label; description and error sit below, as on the text fields
  const below = (
    <>
      <p className="text-sm text-muted">{description}</p>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </>
  );

  switch (def.kind) {
    case 'boolean':
      return (
        <div className="flex flex-col gap-1">
          <Switch label={def.label} checked={value === true} onChange={(checked) => onChange(def.path, checked)} disabled={disabled} />
          {below}
        </div>
      );
    case 'enum':
      return (
        <div className="flex flex-col gap-1">
          <Select
            label={def.label}
            value={typeof value === 'string' ? value : ''}
            onChange={(v) => onChange(def.path, v === '' ? undefined : v)}
            options={[...(def.optional ? [{ value: '', label: 'Not set' }] : []), ...(optionsFor(def, value, provider) ?? []).map((o) => ({ value: o, label: o }))]}
            disabled={disabled}
            className="max-w-64"
          />
          {below}
        </div>
      );
    case 'lines':
    case 'json':
    case 'text':
      return (
        <TextArea
          label={def.kind === 'lines' ? `${def.label} (one per line)` : def.kind === 'json' ? `${def.label} (JSON)` : def.label}
          description={description}
          error={error}
          value={draft}
          onChange={edit}
          mono
          rows={Math.min(8, Math.max(3, draft.split('\n').length + 1))}
          disabled={disabled}
        />
      );
    default:
      return (
        <TextField
          label={def.label}
          description={description}
          error={error}
          value={draft}
          onChange={edit}
          inputMode={def.kind === 'number' ? 'decimal' : undefined}
          mono={def.kind === 'string'}
          disabled={disabled}
          narrow={def.kind === 'number'}
        />
      );
  }
});

function IssueList({ validation }: { validation: PolicyValidation | null }) {
  if (!validation || validation.ok || validation.issues.length === 0) return null;
  return (
    <ul role="alert" aria-label="Validation issues" className="flex flex-col gap-1 text-danger">
      {validation.issues.map((issue, i) => (
        <li key={i} className="flex gap-2">
          <CircleX size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span>
            {issue.path && <Mono>{issue.path}: </Mono>}
            {issue.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

/* ───────────── history ───────────── */

const HistoryRow = memo(function HistoryRow({ version, current, viewing, restoreGate, onView, onRestore }: { version: PolicyVersion; current: boolean; viewing: boolean; restoreGate: string | null; onView: (v: PolicyVersion) => void; onRestore: (v: PolicyVersion) => void }) {
  return (
    <div className={cn(ROW, viewing && 'bg-active')}>
      <Mono className="w-12 shrink-0">v{version.version}</Mono>
      <span className="w-40 shrink-0 truncate">{version.author}</span>
      <span className="w-20 shrink-0 text-muted">
        <RelativeTime iso={version.createdAt} />
      </span>
      <span className="min-w-0 flex-1 truncate text-muted">{version.note ?? 'No note'}</span>
      {current && <Badge tone="accent">Current</Badge>}
      <Button variant="ghost" aria-expanded={viewing} onClick={() => onView(version)}>
        {viewing ? 'Hide' : 'View'}
      </Button>
      {!current && (
        <Button disabledReason={restoreGate} onClick={() => onRestore(version)}>
          Restore
        </Button>
      )}
    </div>
  );
});

function History({ repoId, currentVersion, onRestore }: { repoId: string; currentVersion: number; onRestore: (version: PolicyVersion) => Promise<unknown> }) {
  const query = useQuery((api) => api.policyHistory(repoId || null), [repoId, currentVersion]);
  const gate = useGate('admin');
  const [viewing, setViewing] = useState<PolicyVersion | null>(null);
  const [restoring, setRestoring] = useState<PolicyVersion | null>(null);
  const toggleView = useCallback((v: PolicyVersion) => setViewing((open) => (open?.version === v.version ? null : v)), []);
  return (
    <>
      <DataState query={query} isEmpty={(versions) => versions.length === 0} empty={<EmptyState title="No versions yet — the first save creates one." />}>
        {(versions) => (
          <VirtualList
            label="Policy versions"
            items={versions}
            getKey={(v) => String(v.version)}
            onOpen={toggleView}
            renderRow={(v) => <HistoryRow version={v} current={v.version === currentVersion} viewing={viewing?.version === v.version} restoreGate={gate} onView={toggleView} onRestore={setRestoring} />}
          />
        )}
      </DataState>
      {viewing && (
        <section aria-label={`Version ${viewing.version}`} className="flex max-h-[50%] min-h-0 shrink-0 flex-col border-t border-line">
          <div className={cn(ROW, 'shrink-0 justify-between font-medium')}>
            Version {viewing.version} (read-only)
            <IconButton label="Close version" onClick={() => setViewing(null)}>
              <X size={15} aria-hidden />
            </IconButton>
          </div>
          <pre tabIndex={0} className="focus-inset min-h-0 flex-1 overflow-auto px-4 py-3 font-mono text-sm">
            {viewing.yaml}
          </pre>
        </section>
      )}
      <ConfirmDialog
        open={restoring !== null}
        onOpenChange={(open) => !open && setRestoring(null)}
        title={`Restore version ${restoring?.version ?? ''}?`}
        description="The policy is replaced with this version's YAML and saved as a new version. The current document stays in the history."
        confirmLabel="Restore version"
        onConfirm={() => (restoring ? onRestore(restoring) : undefined)}
      />
    </>
  );
}

/* ───────────── a repository's rule files ───────────── */

type SetRuleFiles = (update: (files: RuleFile[]) => RuleFile[]) => void;
const SCOPE_OPTIONS = (Object.keys(RULE_FILE_SCOPE_LABELS) as RuleFileScope[]).map((value) => ({ value, label: RULE_FILE_SCOPE_LABELS[value] }));

/** Memoized: typing in one file leaves the others alone (an untouched file keeps its identity). */
const RuleFileFields = memo(function RuleFileFields({ index, file, onChange }: { index: number; file: RuleFile; onChange: SetRuleFiles }) {
  const edit = (patch: Partial<RuleFile>) => onChange((files) => files.map((f, i) => (i === index ? { ...f, ...patch } : f)));
  return (
    <li className="flex max-w-[40rem] flex-col gap-2 py-3">
      <div className="flex items-end gap-2">
        <TextField label="Name" value={file.name} onChange={(name) => edit({ name })} maxLength={RULE_FILE_LIMITS.name} placeholder="For example: Testing" className="flex-1" />
        <Select label="Applies to" value={file.appliesTo} onChange={(appliesTo) => edit({ appliesTo })} options={SCOPE_OPTIONS} className="w-52" />
        <IconButton label={`Remove ${file.name.trim() || 'this rule file'}`} onClick={() => onChange((files) => files.filter((_, i) => i !== index))}>
          <X size={14} aria-hidden />
        </IconButton>
      </div>
      <TextArea label="Rules" value={file.text} onChange={(text) => edit({ text })} maxLength={RULE_FILE_LIMITS.text} rows={8} />
    </li>
  );
});

function RuleFilesPanel({ global, files, problem, onChange }: { global: boolean; files: RuleFile[]; problem: string | null; onChange: SetRuleFiles }) {
  const add = (
    <Button disabledReason={files.length >= RULE_FILE_LIMITS.files ? `At most ${RULE_FILE_LIMITS.files} rule files fit here` : null} onClick={() => onChange((prev) => [...prev, newRuleFile(prev)])}>
      Add rule file
    </Button>
  );
  return (
    <Page>
      <Section title="Rule files" aside={files.length > 0 && add}>
        <p className="pb-3 text-muted">{ruleFilesHelp(global)} Saved together with the policy.</p>
        {problem && (
          <p role="alert" className="pb-3 text-danger">
            {problem}
          </p>
        )}
        {files.length ? (
          <Rows label="Rule files">
            {files.map((file, index) => (
              // by position: the fields are controlled, so nothing is kept per row
              <RuleFileFields key={index} index={index} file={file} onChange={onChange} />
            ))}
          </Rows>
        ) : (
          <EmptyState title="No rule files yet. Add one for anything the settings do not cover." action={add} />
        )}
      </Section>
    </Page>
  );
}

/* ───────────── editor ───────────── */

type TabId = 'structured' | 'yaml' | 'preview' | 'history' | 'workflow' | 'ruleFiles';
const TABS: ReadonlyArray<TabDef<TabId>> = [
  { id: 'structured', label: 'Structured' },
  { id: 'yaml', label: 'YAML' },
  { id: 'preview', label: 'Preview' },
  { id: 'history', label: 'History' },
  { id: 'ruleFiles', label: 'Rule files' },
  { id: 'workflow', label: 'WORKFLOW.md' },
];
/** WORKFLOW.md is one document for every repository: it is edited under the global policy only */
const REPO_TABS = TABS.filter((t) => t.id !== 'workflow');

const NONE: ReadonlySet<string> = new Set();
const sectionId = (key: string) => `rules-section-${key}`;
/** Instant, not smooth: the jump is navigation, and motion here would have to be undone for reduced-motion anyway. */
function jumpTo(id: string) {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
}

function Editor({ repoId, loaded, globalEffective }: { repoId: string; loaded: PolicyDocument; globalEffective: unknown }) {
  const { api } = useSession().client;
  const saveGate = useGate('admin');
  const validateGate = useGate('viewer');
  const saving = useAction();
  const validating = useAction();

  /** what the server holds: the reference for "unsaved changes" and for Discard */
  const [doc, setDoc] = useState(loaded);
  const [effective, setEffective] = useState<unknown>(loaded.effective);
  /** hand-edited (or loaded) YAML text; null = regenerated from the structured fields */
  const [handYaml, setHandYaml] = useState<string | null>(loaded.yaml);
  /** the YAML was edited by hand since the structured fields were last refreshed from the server */
  const [stale, setStale] = useState(false);
  const [workflowMd, setWorkflowMd] = useState(loaded.workflowMd);
  const [ruleFiles, setRuleFiles] = useState(loaded.ruleFiles);
  const [note, setNote] = useState('');
  const [tab, setTab] = useState<TabId>('structured');
  /** a validation result, with the document it was made for (compared by identity, so nothing is serialized to ask "still current?") */
  const [validation, setValidation] = useState<{ result: PolicyValidation; handYaml: string | null; effective: unknown } | null>(null);
  const [invalid, setInvalid] = useState(NONE);
  /** bumps when the fields are replaced from the server, so their local drafts reset */
  const [rev, setRev] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);

  // Serialized only when it is needed (validate, save, the YAML tab), never per keystroke in a field.
  // A repository override only carries what differs from the global policy.
  const buildYaml = () => handYaml ?? structuredYaml(effective, repoId ? globalEffective : null);
  // a structured edit replaces `effective`, so identity is enough to know the fields were touched
  const dirty = (handYaml !== null ? handYaml !== doc.yaml : effective !== doc.effective) || workflowMd !== doc.workflowMd || ruleFiles !== doc.ruleFiles;
  const validationCurrent = validation !== null && validation.handYaml === handYaml && validation.effective === effective;
  // Which fields exist only changes when the server replaces them (`rev`), not while one is being typed in;
  // stable defs also keep every memoized Setting but the edited one from re-rendering.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sections = useMemo(() => policySections(effective), [rev]);
  const issues = validation && !validation.result.ok ? validation.result.issues : [];
  const issueFor = (id: string) =>
    issues
      .filter((i) => i.path === id || i.path.startsWith(`${id}.`))
      .map((i) => i.message)
      .join(' ') || null;

  const adopt = (next: PolicyDocument) => {
    setDoc(next);
    setEffective(next.effective);
    setHandYaml(next.yaml);
    setWorkflowMd(next.workflowMd);
    setRuleFiles(next.ruleFiles);
    setStale(false);
    setValidation(null);
    setInvalid(NONE);
    setRev((r) => r + 1);
    setNote('');
  };

  const change = useCallback((path: string[], value: unknown) => {
    setEffective((prev: unknown) => setField(isMap(prev) ? prev : {}, path, value));
    setHandYaml(null);
  }, []);
  const setValidity = useCallback((id: string, valid: boolean) => {
    setInvalid((prev) => {
      if (prev.has(id) !== valid) return prev;
      const next = new Set(prev);
      if (valid) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const validate = async () => {
    const result = await validating.run('validate', () => api.validatePolicy(repoId || null, buildYaml()));
    if (!result) return;
    // the server's reading of the YAML becomes the structured fields
    setValidation({ result, handYaml, effective: result.effective ?? effective });
    if (result.effective !== null) {
      setEffective(result.effective);
      setStale(false);
      setRev((r) => r + 1);
    }
  };

  const save = async () => {
    let named = false;
    const saved = await saving.run(
      'save',
      () =>
        api.updatePolicy({ repoId: repoId || null, yaml: buildYaml(), workflowMd, ruleFiles, note: note.trim() || undefined }).catch((err: unknown) => {
          // a 422 names the rejected settings: show them at their fields, like a failed validation
          if (err instanceof ApiRequestError && err.issues.length) {
            named = true;
            setValidation({ result: { ok: false, issues: err.issues, effective: null }, handYaml, effective });
          }
          throw err;
        }),
      (d) => `Policy saved as version ${d.version}`,
    );
    if (saved) {
      adopt(saved);
      setSaveOpen(false);
    } else if (!named) void validate(); // the failure named no setting: ask the server which ones it rejects
  };

  const ruleFilesIssue = ruleFilesProblem(ruleFiles);
  const blocked = invalid.size > 0 ? 'Fix the highlighted fields first' : null;

  return (
    <>
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-1.5">
        <span aria-live="polite" className="flex min-w-0 flex-1 items-center gap-3">
          <span className="text-muted">Version {doc.version}</span>
          {dirty && <Badge tone="warning">Unsaved changes</Badge>}
          {validation &&
            (!validationCurrent ? (
              <span className="text-muted">Changed since the last validation</span>
            ) : validation.result.ok ? (
              <span className="flex items-center gap-1.5">
                <CircleCheck size={14} aria-hidden className="text-success" />
                Valid
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-danger">
                <CircleX size={14} aria-hidden />
                {issues.length} {issues.length === 1 ? 'issue' : 'issues'}
              </span>
            ))}
          <ActionError error={validating.error} />
        </span>
        {dirty && (
          <Button variant="ghost" onClick={() => adopt(doc)}>
            Discard
          </Button>
        )}
        <Button pending={validating.pending === 'validate'} disabledReason={validateGate ?? blocked} onClick={validate}>
          Validate
        </Button>
        <Popover
          open={saveOpen}
          onOpenChange={setSaveOpen}
          align="end"
          className="flex w-80 flex-col gap-3"
          trigger={
            <Button variant="primary" disabledReason={saveGate ?? blocked ?? ruleFilesIssue ?? (dirty ? null : `Nothing to save — the document matches version ${doc.version}`)}>
              Save…
            </Button>
          }
        >
          <TextField label="Note (optional)" value={note} onChange={setNote} maxLength={200} description="Shown in the version history." />
          {handYaml === null && <p className="text-sm text-muted">The YAML was regenerated from the structured editor — comments are lost.</p>}
          <ActionError error={saving.error} />
          <Button variant="primary" size="md" pending={saving.pending === 'save'} onClick={save}>
            Save policy
          </Button>
        </Popover>
      </div>

      <Tabs
        tabs={(repoId ? REPO_TABS : TABS).map((t) => (t.id === 'yaml' ? { ...t, count: issues.length } : t.id === 'ruleFiles' ? { ...t, count: ruleFiles.length } : t))}
        value={tab}
        onChange={(next) => {
          setTab(next);
          // drafts live in the Structured tab; leaving it drops unparsable ones
          setInvalid(NONE);
        }}
        className="min-h-0 flex-1"
      >
        <TabPanel value="structured" className="flex flex-col">
          {stale && (
            <Strip
              tone="warning"
              icon={<TriangleAlert size={14} aria-hidden />}
              action={
                <Button pending={validating.pending === 'validate'} disabledReason={validateGate} onClick={validate}>
                  Validate
                </Button>
              }
            >
              The YAML was edited by hand, so these fields may not match it. Validate to refresh them from the YAML; they are read-only until then.
            </Strip>
          )}
          <Strip quiet tone="neutral" icon={<Info size={14} aria-hidden />}>
            Saving from the structured editor regenerates the YAML — comments are lost.
            {repoId && ' Only settings that differ from the global policy are written to this repository’s override.'}
          </Strip>
          {isMap(effective) ? (
            <>
              <nav aria-label="Policy sections" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-4 py-1">
                {sections.map((section) => (
                  <Button key={section.key} variant="ghost" onClick={() => jumpTo(sectionId(section.key))}>
                    {humanize(section.key)}
                  </Button>
                ))}
              </nav>
              <Page key={rev}>
                <IssueList validation={validation?.result ?? null} />
                <Section title="Enforced in code — cannot be changed here">
                  <DefList items={HARD_RULE_ITEMS} />
                </Section>
                {sections.map((section) => (
                  // the wrapper is the jump target: focus lands on it, so Tab continues with the section's first field
                  <div key={section.key} id={sectionId(section.key)} tabIndex={-1} className="scroll-mt-4 rounded-sm">
                    <Section title={humanize(section.key)}>
                      <ul className="divide-y divide-line border-y border-line">
                        {section.fields.map((def) => (
                          <li key={def.id} className="max-w-[40rem] py-3">
                            <Setting def={def} value={getAt(effective, def.path)} issue={issueFor(def.id)} disabled={stale} provider={providerFor(effective, def.path)} onChange={change} onValidity={setValidity} />
                          </li>
                        ))}
                      </ul>
                    </Section>
                  </div>
                ))}
              </Page>
            </>
          ) : (
            <ErrorState error="The server returned a policy this version of the app cannot show as fields. Use the YAML tab." />
          )}
        </TabPanel>

        <TabPanel value="yaml" className="flex flex-col gap-3 p-4">
          <IssueList validation={validation?.result ?? null} />
          <TextArea
            label={repoId ? 'Repository override (YAML)' : 'Global policy (YAML)'}
            description="Edited by hand, comments are kept. The structured fields refresh from this text only after Validate."
            value={buildYaml()}
            onChange={(text) => {
              setHandYaml(text);
              setStale(true);
            }}
            mono
            className="min-h-0 flex-1"
          />
        </TabPanel>

        <TabPanel value="preview" className="flex flex-col">
          <Page>
            <p className="text-muted">
              {validation?.result.effective != null
                ? validationCurrent
                  ? 'The effective policy for the document as it is now, from the last validation.'
                  : 'From the last validation — the document has changed since. Validate to refresh.'
                : `The effective policy as saved (version ${doc.version}). Validate to preview unsaved changes.`}
              {repoId && ' Global policy merged with this repository’s override.'}
            </p>
            <pre tabIndex={0} className="overflow-x-auto font-mono text-sm">
              {toYaml(validation?.result.effective ?? doc.effective)}
            </pre>
          </Page>
        </TabPanel>

        <TabPanel value="history" className="flex flex-col">
          <History
            repoId={repoId}
            currentVersion={doc.version}
            onRestore={async (v) => adopt(await api.updatePolicy({ repoId: repoId || null, yaml: v.yaml, note: `Restored version ${v.version}` }))}
          />
        </TabPanel>

        <TabPanel value="ruleFiles" className="flex flex-col">
          <RuleFilesPanel global={!repoId} files={ruleFiles} problem={ruleFilesIssue} onChange={setRuleFiles} />
        </TabPanel>

        {!repoId && (
          <TabPanel value="workflow" className="flex flex-col p-4">
            <TextArea label="WORKFLOW.md" description="Instructions the implementing agent reads before working in any repository. Saved together with the policy." value={workflowMd} onChange={setWorkflowMd} mono className="min-h-0 flex-1" />
          </TabPanel>
        )}
      </Tabs>
    </>
  );
}

export const Rules = memo(function Rules() {
  const repos = useRepos();
  const [repoId, setRepoId] = useState('');
  const query = useQuery(
    async (api) => {
      const doc = await api.policy(repoId || null);
      // an override is written as the difference from the global effective policy
      return { repoId, doc, globalEffective: repoId ? (await api.policy(null)).effective : null };
    },
    [repoId],
  );
  const options = useMemo(() => [{ value: '', label: 'Global policy' }, ...repos.map((r) => ({ value: r.id, label: `${r.owner}/${r.name}` }))], [repos]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 shrink-0 items-center gap-3 border-b border-line px-4">
        <Select inline searchable label="Policy" value={repoId} onChange={setRepoId} options={options} />
        <span className="min-w-0 truncate text-muted">{repoId ? 'This repository’s override, merged over the global policy.' : 'Applies to every repository unless it has an override.'}</span>
      </div>
      <DataState query={query} rows={8}>
        {/* while another repository loads, the previous document must not be shown under the new name */}
        {(data) => (data.repoId === repoId ? <Editor key={repoId} repoId={repoId} loaded={data.doc} globalEffective={data.globalEffective} /> : <SkeletonRows rows={8} />)}
      </DataState>
    </div>
  );
});
