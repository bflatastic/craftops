import { ApiRequestError } from '@craftops/api-client';
import { HARD_RULE_ITEMS, RULE_FILE_LIMITS, RULE_FILE_SCOPE_LABELS, getAt, humanize, isMap, newRuleFile, optionsFor, parseDraft, policySections, providerFor, ruleFilesHelp, ruleFilesProblem, setField, structuredYaml, toDraft, type FieldDef, type PolicyDocument, type PolicyIssue, type RuleFile, type RuleFileScope } from '@craftops/contracts';
import { space } from '@craftops/design-tokens';
import { useNavigation, usePreventRemove } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { StatusStrip } from '@/components/StatusStrip';
import { ActionSheet, Button, Chips, Field, Input, ListPlaceholder, NavRow, Note, PickerSheet, Row, SectionHeader, SwitchRow, T, type ChipOption } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { announce } from '@/lib/announce';
import { confirm, haptic } from '@/lib/perform';
import { repoLabel, selectLive, selectRepos } from '@/lib/selectors';
import { errorMessage, getActive, useRealtime } from '@/lib/session';
import { useColors } from '@/lib/theme';

interface Loaded {
  /** '' = the global policy */
  repoId: string;
  doc: PolicyDocument;
  /** null for the global policy; a repository's override is written as the difference from this */
  globalEffective: unknown;
}

const NONE: ReadonlySet<string> = new Set();
const NO_ISSUES: readonly PolicyIssue[] = [];
const NO_FILES: RuleFile[] = [];
const GLOBAL: ChipOption<string> = { id: '', label: 'Global policy' };
const NOT_SET = 'Not set';
const LABEL_SUFFIX: Partial<Record<FieldDef['kind'], string>> = { lines: ' (one per line)', json: ' (JSON)' };
const askDiscard = () => confirm('Discard unsaved changes?', 'The rules you changed have not been saved.', 'Discard', 'Keep editing', true);

/** What the keyboard typed, as the field needs it: iOS turns quotes into curly ones (not JSON), and some keypads type a decimal comma. */
const typedAs = (kind: FieldDef['kind'], text: string) => (kind === 'json' ? text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'") : kind === 'number' ? text.replace(',', '.') : text);

/* ───────────── one setting ───────────── */

interface SettingProps {
  def: FieldDef;
  value: unknown;
  /** the server's validation messages for this setting */
  issue: string | null;
  disabled: boolean;
  /** for a role's model: the provider picked for that role, which decides the models offered */
  provider?: string;
  onChange: (path: string[], value: unknown) => void;
  onValidity: (id: string, valid: boolean) => void;
}

const Setting = memo(function Setting({ def, value, issue, disabled, provider, onChange, onValidity }: SettingProps) {
  const c = useColors();
  const [draft, setDraft] = useState(() => toDraft(def.kind, value));
  const [parseError, setParseError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const described = [def.description, issue].filter(Boolean).join(' ') || undefined;

  if (def.kind === 'boolean') return <SwitchRow label={def.label} description={described} value={value === true} disabled={disabled} onChange={(on) => onChange(def.path, on)} />;

  if (def.kind === 'enum') {
    const current = typeof value === 'string' ? value : '';
    const others = [...(def.optional ? [''] : []), ...(optionsFor(def, value, provider) ?? [])].filter((option) => option !== current);
    return (
      <>
        <Row accessible style={styles.nowrap} onPress={disabled ? undefined : () => setChoosing(true)} accessibilityLabel={`${def.label}: ${current || NOT_SET}`} accessibilityHint={described}>
          <View style={styles.fill}>
            <T>{def.label}</T>
            {described ? (
              <T variant="secondary" color="textMuted">
                {described}
              </T>
            ) : null}
          </View>
          <T color="textMuted">{current || NOT_SET}</T>
        </Row>
        {choosing ? <ActionSheet title={def.label} choices={others.map((option) => ({ id: option || NOT_SET, label: option || NOT_SET, onPress: () => onChange(def.path, option || undefined) }))} onClose={() => setChoosing(false)} /> : null}
      </>
    );
  }

  const edit = (typed: string) => {
    const text = typedAs(def.kind, typed);
    setDraft(text);
    const parsed = parseDraft(def, text);
    setParseError(parsed.error);
    onValidity(def.id, parsed.error === null);
    // an unparsable draft never reaches the document
    if (parsed.error === null) onChange(def.path, parsed.value);
  };
  const number = def.kind === 'number';
  const multiline = def.kind === 'lines' || def.kind === 'json' || def.kind === 'text';
  return (
    <View style={[styles.field, { borderBottomColor: c.border }]}>
      <Input
        label={`${def.label}${LABEL_SUFFIX[def.kind] ?? ''}`}
        helper={def.description}
        error={parseError ?? issue}
        value={draft}
        onChangeText={edit}
        editable={!disabled}
        mono={!number}
        keyboardType={number ? 'decimal-pad' : 'default'}
        multiline={multiline}
        // grows with its text; the screen scrolls, not the field
        scrollEnabled={false}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        style={multiline ? styles.multiline : undefined}
      />
    </View>
  );
});

/* ───────────── one rule file of a repository ───────────── */

type SetRuleFiles = (update: (files: RuleFile[]) => RuleFile[]) => void;
const SCOPE_OPTIONS: ChipOption<RuleFileScope>[] = (Object.keys(RULE_FILE_SCOPE_LABELS) as RuleFileScope[]).map((id) => ({ id, label: RULE_FILE_SCOPE_LABELS[id] }));

/** Memoized: typing in one file leaves the others alone (an untouched file keeps its identity). */
const RuleFileFields = memo(function RuleFileFields({ index, file, disabled, onChange }: { index: number; file: RuleFile; disabled: boolean; onChange: SetRuleFiles }) {
  const c = useColors();
  const edit = (patch: Partial<RuleFile>) => onChange((files) => files.map((f, i) => (i === index ? { ...f, ...patch } : f)));
  return (
    <View style={[styles.field, styles.file, { borderBottomColor: c.border }]}>
      <Input label="Name" value={file.name} onChangeText={(name) => edit({ name })} editable={!disabled} maxLength={RULE_FILE_LIMITS.name} placeholder="For example: Testing" />
      <View style={styles.input}>
        <T variant="secondary" weight="medium">
          Applies to
        </T>
        {/* the chips bring their own side padding */}
        <View style={styles.scope}>
          <Chips label="Applies to" options={SCOPE_OPTIONS} value={file.appliesTo} onChange={(appliesTo) => edit({ appliesTo })} disabled={disabled} />
        </View>
      </View>
      {/* grows with its text; the screen scrolls, not the field */}
      <Input label="Rules" value={file.text} onChangeText={(text) => edit({ text })} editable={!disabled} maxLength={RULE_FILE_LIMITS.text} multiline scrollEnabled={false} style={styles.multiline} />
      <Button label={`Remove ${file.name.trim() || 'this rule file'}`} disabled={disabled} onPress={() => onChange((files) => files.filter((_, i) => i !== index))} />
    </View>
  );
});

/* ───────────── which policy ───────────── */

function PolicyPicker({ repoId, dirty, onPick }: { repoId: string; dirty: boolean; onPick: (repoId: string) => void }) {
  const repos = useRealtime(selectRepos);
  const [open, setOpen] = useState(false);
  const options = useMemo(() => [GLOBAL, ...repos.map((repo) => ({ id: repo.id, label: repoLabel(repo) }))], [repos]);
  // asked before the sheet opens: a system alert cannot appear while a sheet is closing
  const choose = async () => {
    if (!dirty || (await askDiscard())) setOpen(true);
  };
  return (
    <>
      <NavRow
        label={options.find((option) => option.id === repoId)?.label ?? GLOBAL.label}
        description={repoId ? 'This repository’s override, merged over the global policy. Tap to choose another.' : 'Applies to every repository unless it has an override. Tap to choose a repository.'}
        onPress={() => void choose()}
      />
      {open ? <PickerSheet title="Policy" options={options} value={repoId} onChange={onPick} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/* ───────────── screen ───────────── */

export default function RulesScreen() {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive), 'admin');

  const [repoId, setRepoId] = useState('');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** the policy as edited here; undefined until a setting is touched */
  const [edited, setEdited] = useState<unknown>(undefined);
  /** the repository's rule files as edited here; undefined until one is touched */
  const [files, setFiles] = useState<RuleFile[] | undefined>(undefined);
  const [invalid, setInvalid] = useState(NONE);
  const [issues, setIssues] = useState(NO_ISSUES);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** bumps when the fields are replaced (saved, discarded), so their typed drafts start over */
  const [fieldsKey, setFieldsKey] = useState(0);

  useEffect(() => {
    let stale = false;
    const { api } = getActive().client;
    (async () => {
      const doc = await api.policy(repoId || null);
      return { repoId, doc, globalEffective: repoId ? (await api.policy(null)).effective : null };
    })().then(
      (next) => !stale && setLoaded(next),
      (err: unknown) => !stale && setLoadError(errorMessage(err, 'Could not load the rules.')),
    );
    return () => {
      stale = true;
    };
  }, [repoId, attempt]);

  // while another policy loads, the previous one must not be shown under the new name
  const current = loaded?.repoId === repoId ? loaded : null;
  const dirty = edited !== undefined || files !== undefined;
  const savedFiles = current?.doc.ruleFiles ?? NO_FILES;
  const ruleFiles = files ?? savedFiles;
  const filesProblem = files ? ruleFilesProblem(files) : null;
  const effective = dirty ? edited : current?.doc.effective;
  // which settings exist only changes when the server's document does, not while one is typed in
  const sections = useMemo(() => policySections(current?.doc.effective), [current]);

  const startOver = () => {
    setEdited(undefined);
    setFiles(undefined);
    setInvalid(NONE);
    setIssues(NO_ISSUES);
    setSaveError(null);
    setFieldsKey((key) => key + 1);
  };
  const pick = (next: string) => {
    if (next === repoId) return;
    startOver();
    setLoadError(null);
    setRepoId(next);
  };

  // stable, so typing in one setting re-renders that setting only
  const saved = current?.doc.effective;
  const change = useCallback((path: string[], value: unknown) => setEdited((prev: unknown) => setField(isMap(prev) ? prev : isMap(saved) ? saved : {}, path, value)), [saved]);
  const changeFiles = useCallback<SetRuleFiles>((update) => setFiles((prev) => update(prev ?? savedFiles)), [savedFiles]);
  const setValidity = useCallback(
    (id: string, valid: boolean) =>
      setInvalid((prev) => {
        if (prev.has(id) !== valid) return prev;
        const next = new Set(prev);
        if (valid) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const issueFor = (id: string) =>
    issues
      .filter((issue) => issue.path === id || issue.path.startsWith(`${id}.`))
      .map((issue) => issue.message)
      .join(' ') || null;

  const save = async () => {
    if (!current) return;
    setSaving(true);
    setSaveError(null);
    try {
      const doc = await getActive().client.api.updatePolicy({
        repoId: repoId || null,
        // settings nobody touched keep the policy text as it was written, comments included
        yaml: edited === undefined ? current.doc.yaml : structuredYaml(edited, current.globalEffective),
        ruleFiles: files,
      });
      haptic.confirmed();
      announce(`Rules saved as version ${doc.version}.`);
      setLoaded({ ...current, doc });
      startOver();
    } catch (err) {
      haptic.error();
      // a refusal names the rejected settings in its message; they are also shown at their fields
      setIssues(err instanceof ApiRequestError ? err.issues : NO_ISSUES);
      setSaveError(errorMessage(err, 'The server did not save the rules.'));
    }
    setSaving(false);
  };

  usePreventRemove(dirty && !saving, ({ data }) => {
    void askDiscard().then((leave) => leave && navigation.dispatch(data.action));
  });

  return (
    <View style={styles.fill}>
      <ScrollView contentInsetAdjustmentBehavior="automatic" automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentContainerStyle={styles.content}>
        <StatusStrip />
        <PolicyPicker repoId={repoId} dirty={dirty} onPick={pick} />
        <View style={styles.block}>
          {block ? (
            <Note quiet tone="warning" icon="lock">
              {block}
            </Note>
          ) : null}
          <Note quiet>
            {`Saving rewrites the policy file from these settings, so comments written by hand in it are lost.${repoId ? ' Only settings that differ from the global policy are written to this repository’s override.' : ''} The YAML text, the version history and WORKFLOW.md are in the desktop app.`}
          </Note>
        </View>
        {!current ? (
          <ListPlaceholder
            phase={loadError ? 'error' : 'loading'}
            error={loadError}
            title=""
            onRetry={() => {
              setLoadError(null);
              setAttempt((n) => n + 1);
            }}
          />
        ) : !sections.length ? (
          <View style={styles.block}>
            <Note tone="warning" icon="warning">
              The server returned rules this version of the app cannot show as settings. Use the desktop app.
            </Note>
          </View>
        ) : (
          <View key={`${repoId}:${fieldsKey}`}>
            <SectionHeader title="Rule files" detail={ruleFiles.length ? `${ruleFiles.length} of ${RULE_FILE_LIMITS.files}` : undefined} />
            {ruleFiles.map((file, index) => (
              // by position: the fields are controlled, so nothing is kept per row
              <RuleFileFields key={index} index={index} file={file} disabled={!!block || saving} onChange={changeFiles} />
            ))}
            <View style={styles.block}>
              <Note quiet>{ruleFilesHelp(!repoId)}</Note>
              <Button label="Add rule file" disabled={!!block || saving || ruleFiles.length >= RULE_FILE_LIMITS.files} onPress={() => changeFiles((prev) => [...prev, newRuleFile(prev)])} />
            </View>
            <SectionHeader title="Enforced in code — cannot be changed" detail={`Version ${current.doc.version}`} />
            {HARD_RULE_ITEMS.map(([label, value]) => (
              <Field key={label} label={label} value={value} />
            ))}
            {sections.map((section) => (
              <View key={section.key}>
                <SectionHeader title={humanize(section.key)} />
                {section.fields.map((def) => (
                  <Setting key={def.id} def={def} value={getAt(effective, def.path)} issue={issueFor(def.id)} disabled={!!block || saving} provider={providerFor(effective, def.path)} onChange={change} onValidity={setValidity} />
                ))}
              </View>
            ))}
          </View>
        )}
      </ScrollView>
      {dirty ? (
        <View style={[styles.bar, { backgroundColor: c.surface, borderTopColor: c.border, paddingBottom: Math.max(insets.bottom, space[5]) }]}>
          {saveError ? (
            <Note tone="danger" icon="warning">
              {saveError}
            </Note>
          ) : invalid.size || filesProblem ? (
            <Note quiet tone="warning" icon="warning">
              {invalid.size ? 'Fix the marked fields first.' : (filesProblem ?? '')}
            </Note>
          ) : null}
          <View style={styles.barButtons}>
            <Button label="Discard" disabled={saving} onPress={startOver} style={styles.fill} />
            <Button variant="primary" label={saving ? 'Saving…' : 'Save rules'} pending={saving} disabled={invalid.size > 0 || !!filesProblem} onPress={() => void save()} style={styles.fill} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  nowrap: { flexWrap: 'nowrap' },
  content: { paddingBottom: space[10] },
  block: { gap: space[5], paddingHorizontal: space[6], paddingVertical: space[5] },
  field: { paddingHorizontal: space[6], paddingVertical: space[5], borderBottomWidth: StyleSheet.hairlineWidth },
  multiline: { textAlignVertical: 'top' },
  file: { gap: space[5] },
  input: { gap: space[3] },
  scope: { marginHorizontal: -space[5] },
  bar: { gap: space[4], paddingHorizontal: space[6], paddingTop: space[5], borderTopWidth: StyleSheet.hairlineWidth },
  barButtons: { flexDirection: 'row', gap: space[5] },
});
