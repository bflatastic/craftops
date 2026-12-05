import { ApiRequestError } from '@craftops/api-client';
import { HARD_RULES, Policy, type PolicyDocument, type PolicyValidation, type PolicyVersion } from '@craftops/contracts';
import { CircleCheck, CircleX, Info, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { memo, useCallback, useMemo, useState } from 'react';
import { useSession } from '../app/session';
import { useAction, useGate, useQuery, useRepos } from '../app/store';
import { changedFrom, isMap, toYaml } from '../lib/yaml';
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
} from '../ui';

type Json = Record<string, unknown>;

/* ───────────── schema introspection (descriptions and enum options only) ───────────── */

/** The few zod 4 internals read here, duck-typed so a shape change degrades to "no description", never a crash. */
interface SchemaNode {
  description?: string;
  def?: { type?: string; innerType?: SchemaNode; element?: SchemaNode };
  shape?: Record<string, SchemaNode>;
  options?: readonly unknown[];
}
const WRAPPERS = new Set(['default', 'prefault', 'optional', 'nullable']);

/** Strip default / optional wrappers; the description may sit on any layer. */
function unwrap(schema: SchemaNode | undefined) {
  let node = schema;
  let description = node?.description;
  let optional = false;
  while (node?.def?.type && WRAPPERS.has(node.def.type)) {
    optional ||= node.def.type === 'optional';
    node = node.def.innerType;
    description ??= node?.description;
  }
  return { node, description, optional };
}

function schemaAt(path: readonly string[]) {
  let at = unwrap(Policy as unknown as SchemaNode);
  for (const key of path) at = unwrap(at.node?.shape?.[key]);
  const { node } = at;
  return {
    description: at.description,
    optional: at.optional,
    type: node?.def?.type,
    elementType: node?.def?.element?.def?.type,
    options: node?.def?.type === 'enum' && node.options ? node.options.filter((o): o is string => typeof o === 'string') : null,
    keys: node?.shape ? Object.keys(node.shape) : [],
  };
}

/* ───────────── field model ───────────── */

/** `text` is a multi-line string (templates): a single-line input would drop its line breaks */
type Kind = 'boolean' | 'number' | 'string' | 'text' | 'enum' | 'lines' | 'json';
interface FieldDef {
  path: string[];
  /** dotted path, as the server reports it in validation issues */
  id: string;
  label: string;
  description: string | undefined;
  kind: Kind;
  options: string[] | null;
  optional: boolean;
}

const ACRONYMS: Record<string, string> = { pr: 'PR', prs: 'PRs', ci: 'CI', usd: 'USD', ai: 'AI' };
function humanize(key: string): string {
  const text = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_]+/)
    .map((w) => ACRONYMS[w] ?? w)
    .join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Mirrors SUGGESTION in packages/policy/src/policy.ts (`describePolicy`): these are preferences, every other setting
 * is enforced by the scheduler, the policy engine or the publication gate.
 */
const PREFERENCE = /^(notifications\.|publishing\.(commitFormat|prTitle|prBodyTemplate)$|budgets\.alertAtFraction$)/;

const PRIMITIVE_KINDS: Record<string, Kind> = { boolean: 'boolean', number: 'number', string: 'string', enum: 'enum' };

function kindOf(value: unknown, schema: ReturnType<typeof schemaAt>): Kind | 'group' | null {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return schema.options ? 'enum' : value.includes('\n') ? 'text' : 'string';
  if (Array.isArray(value)) return value.every((v) => typeof v === 'string') && (value.length > 0 || schema.elementType === 'string') ? 'lines' : 'json';
  // a schema object is a group of settings; a record (free-form keys) is edited whole
  if (isMap(value)) return schema.type === 'record' ? 'json' : 'group';
  // an optional setting that is not set: only offered when the schema says what it is
  return value === undefined && schema.optional ? (PRIMITIVE_KINDS[schema.type ?? ''] ?? null) : null;
}

function collectFields(value: unknown, path: string[], out: FieldDef[] = []): FieldDef[] {
  const schema = schemaAt(path);
  const kind = kindOf(value, schema);
  if (kind === 'group') {
    const map = value as Json;
    for (const key of new Set([...Object.keys(map), ...schema.keys])) collectFields(map[key], [...path, key], out);
  } else if (kind) {
    out.push({ path, id: path.join('.'), label: path.slice(1).map(humanize).join(' · ') || humanize(path[0] ?? ''), description: schema.description, kind, options: schema.options, optional: schema.optional });
  }
  return out;
}

function setAt(obj: Json, path: readonly string[], value: unknown): Json {
  const [head = '', ...rest] = path;
  const next = { ...obj };
  if (rest.length) next[head] = setAt(isMap(obj[head]) ? obj[head] : {}, rest, value);
  else if (value === undefined) delete next[head];
  else next[head] = value;
  return next;
}
const getAt = (obj: unknown, path: readonly string[]) => path.reduce<unknown>((v, key) => (isMap(v) ? v[key] : undefined), obj);

const toDraft = (kind: Kind, value: unknown): string => (value === undefined ? '' : kind === 'lines' ? (value as string[]).join('\n') : kind === 'json' ? JSON.stringify(value, null, 2) : String(value));

function parseDraft(def: FieldDef, text: string): { value: unknown; error: string | null } {
  if (def.optional && text.trim() === '') return { value: undefined, error: null };
  switch (def.kind) {
    case 'number': {
      const n = Number(text);
      return text.trim() === '' || !Number.isFinite(n) ? { value: undefined, error: 'Enter a number.' } : { value: n, error: null };
    }
    case 'lines':
      return {
        value: text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        error: null,
      };
    case 'json':
      try {
        return { value: JSON.parse(text) as unknown, error: null };
      } catch (err) {
        return { value: undefined, error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
      }
    default:
      return { value: text, error: null };
  }
}

/* ───────────── one setting ───────────── */

interface SettingProps {
  def: FieldDef;
  value: unknown;
  /** server validation messages for this path */
  issue: string | null;
  disabled: boolean;
  onChange: (path: string[], value: unknown) => void;
  onValidity: (id: string, valid: boolean) => void;
}

const Setting = memo(function Setting({ def, value, issue, disabled, onChange, onValidity }: SettingProps) {
  const [draft, setDraft] = useState(() => toDraft(def.kind, value));
  const [parseError, setParseError] = useState<string | null>(null);
  const error = parseError ?? issue;
  const enforced = !PREFERENCE.test(def.id);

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
            options={[...(def.optional ? [{ value: '', label: 'Not set' }] : []), ...(def.options ?? []).map((o) => ({ value: o, label: o }))]}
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

/* ───────────── editor ───────────── */

const TABS = [
  { id: 'structured', label: 'Structured' },
  { id: 'yaml', label: 'YAML' },
  { id: 'preview', label: 'Preview' },
  { id: 'history', label: 'History' },
  { id: 'workflow', label: 'WORKFLOW.md' },
] as const;
type TabId = (typeof TABS)[number]['id'];

const NONE: ReadonlySet<string> = new Set();
const sectionId = (key: string) => `rules-section-${key}`;
/** Instant, not smooth: the jump is navigation, and motion here would have to be undone for reduced-motion anyway. */
function jumpTo(id: string) {
  const el = document.getElementById(id);
  el?.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
}
const HARD_RULE_ITEMS = Object.entries(HARD_RULES).map(([key, value]) => [humanize(key), value === false ? 'Never' : String(value)] as const);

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
  const buildYaml = () => handYaml ?? toYaml(repoId ? (changedFrom(effective, globalEffective) ?? {}) : effective);
  // a structured edit replaces `effective`, so identity is enough to know the fields were touched
  const dirty = (handYaml !== null ? handYaml !== doc.yaml : effective !== doc.effective) || workflowMd !== doc.workflowMd;
  const validationCurrent = validation !== null && validation.handYaml === handYaml && validation.effective === effective;
  // Which fields exist only changes when the server replaces them (`rev`), not while one is being typed in;
  // stable defs also keep every memoized Setting but the edited one from re-rendering.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sections = useMemo(() => (isMap(effective) ? Object.keys(effective).map((key) => ({ key, fields: collectFields(effective[key], [key]) })) : []), [rev]);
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
    setStale(false);
    setValidation(null);
    setInvalid(NONE);
    setRev((r) => r + 1);
    setNote('');
  };

  const change = useCallback((path: string[], value: unknown) => {
    setEffective((prev: unknown) => setAt(isMap(prev) ? prev : {}, path, value));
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
        api.updatePolicy({ repoId: repoId || null, yaml: buildYaml(), workflowMd, note: note.trim() || undefined }).catch((err: unknown) => {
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
            <Button variant="primary" disabledReason={saveGate ?? blocked ?? (dirty ? null : `Nothing to save — the document matches version ${doc.version}`)}>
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
        tabs={TABS.map((t) => (t.id === 'yaml' ? { ...t, count: issues.length } : t))}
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
                            <Setting def={def} value={getAt(effective, def.path)} issue={issueFor(def.id)} disabled={stale} onChange={change} onValidity={setValidity} />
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

        <TabPanel value="workflow" className="flex flex-col p-4">
          <TextArea label="WORKFLOW.md" description="Instructions the agents read before working in a repository. Saved together with the policy." value={workflowMd} onChange={setWorkflowMd} mono className="min-h-0 flex-1" />
        </TabPanel>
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
