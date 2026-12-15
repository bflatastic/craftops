import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DEFAULT_POLICY, MODEL_IDS } from './policy';
import { getAt, optionsFor, parseDraft, policySections, providerFor, setAt, setField, structuredYaml, toDraft } from './policy-form';

const fields = policySections(DEFAULT_POLICY).flatMap((section) => section.fields);
const field = (id: string) => fields.find((f) => f.id === id);

describe('policySections', () => {
  it('lists every setting of the shipped policy with its kind and description', () => {
    expect(policySections(DEFAULT_POLICY).map((section) => section.key)).toEqual(Object.keys(DEFAULT_POLICY));
    expect(field('publishing.autoMerge')).toMatchObject({ kind: 'boolean', label: 'Auto merge' });
    expect(field('budgets.perTaskUsd')).toMatchObject({ kind: 'number', label: 'Per task USD' });
    expect(field('eligibility.trustedLabels')).toMatchObject({ kind: 'lines' });
    expect(field('validation.runContributorCode')).toMatchObject({ kind: 'enum', options: ['never', 'container_only', 'host'] });
    expect(field('concurrency.perProvider')).toMatchObject({ kind: 'json' });
    expect(field('publishing.prBodyTemplate')).toMatchObject({ kind: 'text' });
    expect(field('models.review.reasoningEffort')).toMatchObject({ kind: 'enum', optional: true });
    // a model is chosen from what its provider takes, not typed
    expect(field('models.review.model')).toMatchObject({ kind: 'enum', options: MODEL_IDS.codex, optional: false });
    expect(field('models.implement.model')).toMatchObject({ kind: 'enum', options: MODEL_IDS.claude });
    // one written into the YAML is kept as a choice; a provider with no list keeps the text field
    const custom = policySections({ models: { review: { provider: 'codex', model: 'gpt-next' }, triage: { provider: 'mock', model: 'm1' } } })[0]!.fields;
    expect(custom.find((f) => f.id === 'models.review.model')).toMatchObject({ kind: 'enum', options: [...MODEL_IDS.codex!, 'gpt-next'] });
    expect(custom.find((f) => f.id === 'models.triage.model')).toMatchObject({ kind: 'string', options: null });
    expect(field('budgets.dailyUsd')?.description).toMatch(/today/);
  });

  it('offers the models of the provider picked for a role, before that is saved', () => {
    const def = field('models.implement.model')!;
    // the field list is the saved policy's, so the choices come from the provider as it is edited
    const edited = setField(DEFAULT_POLICY, ['models', 'implement', 'provider'], 'codex');
    expect(providerFor(edited, def.path)).toBe('codex');
    expect(providerFor(edited, ['models', 'implement', 'provider'])).toBeUndefined();
    expect(providerFor(edited, ['budgets', 'dailyUsd'])).toBeUndefined();
    // the model the role had is not one Codex takes: it becomes Codex's own default
    expect(getAt(edited, def.path)).toBe('default');
    expect(optionsFor(def, getAt(edited, def.path), 'codex')).toEqual(MODEL_IDS.codex);
    const astra = 'gpt-6.3-astra';
    expect(optionsFor(def, 'default', 'codex')).toContain(astra);
    expect(optionsFor(def, 'default', 'claude')).not.toContain(astra);
    expect(getAt(setField(edited, def.path, astra), def.path)).toBe(astra);
    // a model both providers know by the same name stays, and so does one typed into the YAML for the same provider
    expect(getAt(setField(setAt(DEFAULT_POLICY, def.path, 'default'), ['models', 'implement', 'provider'], 'codex'), def.path)).toBe('default');
    expect(optionsFor(def, 'gpt-next', 'codex')).toEqual([...MODEL_IDS.codex!, 'gpt-next']);
    // any other field keeps its own choices, and any other edit is a plain one
    expect(optionsFor(field('validation.runContributorCode')!, 'host', undefined)).toEqual(['never', 'container_only', 'host']);
    expect(setField(DEFAULT_POLICY, ['budgets', 'dailyUsd'], 9)).toEqual(setAt(DEFAULT_POLICY, ['budgets', 'dailyUsd'], 9));
  });

  it('is empty for something that is not a map', () => {
    expect(policySections(null)).toEqual([]);
  });
});

describe('typed text', () => {
  it('reads back what a field shows', () => {
    // on/off settings are switches: they are never typed
    for (const f of fields.filter((f) => f.kind !== 'boolean')) {
      const value = getAt(DEFAULT_POLICY, f.path);
      expect(parseDraft(f, toDraft(f.kind, value)), f.id).toEqual({ value, error: null });
    }
  });

  it('refuses text that is not what the field holds', () => {
    expect(parseDraft({ kind: 'number', optional: false }, 'abc').error).toBe('Enter a number.');
    expect(parseDraft({ kind: 'number', optional: false }, '').error).toBe('Enter a number.');
    expect(parseDraft({ kind: 'json', optional: false }, '{ codex: 1 }').error).toMatch(/Not valid JSON/);
    expect(parseDraft({ kind: 'string', optional: true }, ' ')).toEqual({ value: undefined, error: null });
    expect(parseDraft({ kind: 'lines', optional: false }, ' a \n\n b ').value).toEqual(['a', 'b']);
  });
});

describe('structuredYaml', () => {
  const edited = setAt(DEFAULT_POLICY, ['budgets', 'dailyUsd'], 40);

  it('writes the whole policy for the global document', () => {
    expect(parse(structuredYaml(edited, null))).toEqual(edited);
    expect(DEFAULT_POLICY.budgets.dailyUsd).toBe(25);
  });

  it('writes only what differs for a repository override', () => {
    expect(parse(structuredYaml(edited, DEFAULT_POLICY))).toEqual({ budgets: { dailyUsd: 40 } });
    expect(parse(structuredYaml(DEFAULT_POLICY, DEFAULT_POLICY))).toEqual({});
  });
});
