import { HARD_RULES, MODEL_IDS, Policy } from './policy';
import { changedFrom, isMap, toYaml } from './yaml';

/**
 * The policy as a list of settings, for the Rules editors of the apps: which fields exist, how each is typed in and
 * read back. No rendering here.
 */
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
export type FieldKind = 'boolean' | 'number' | 'string' | 'text' | 'enum' | 'lines' | 'json';
export interface FieldDef {
  path: string[];
  /** dotted path, as the server reports it in validation issues */
  id: string;
  label: string;
  description: string | undefined;
  kind: FieldKind;
  options: string[] | null;
  optional: boolean;
}

const ACRONYMS: Record<string, string> = { pr: 'PR', prs: 'PRs', ci: 'CI', usd: 'USD', ai: 'AI' };
export function humanize(key: string): string {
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
export const isPreference = (fieldId: string) => PREFERENCE.test(fieldId);

/** What the code enforces whatever the policy says, as label and value. */
export const HARD_RULE_ITEMS = Object.entries(HARD_RULES).map(([key, value]) => [humanize(key), value === false ? 'Never' : String(value)] as const);

const PRIMITIVE_KINDS: Record<string, FieldKind> = { boolean: 'boolean', number: 'number', string: 'string', enum: 'enum' };

function kindOf(value: unknown, schema: ReturnType<typeof schemaAt>): FieldKind | 'group' | null {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return schema.options ? 'enum' : value.includes('\n') ? 'text' : 'string';
  if (Array.isArray(value)) return value.every((v) => typeof v === 'string') && (value.length > 0 || schema.elementType === 'string') ? 'lines' : 'json';
  // a schema object is a group of settings; a record (free-form keys) is edited whole
  if (isMap(value)) return schema.type === 'record' ? 'json' : 'group';
  // an optional setting that is not set: only offered when the schema says what it is
  return value === undefined && schema.optional ? (PRIMITIVE_KINDS[schema.type ?? ''] ?? null) : null;
}

const isModelField = (path: readonly string[]) => path[0] === 'models' && path.at(-1) === 'model';
/** What a provider takes, and the model the role has now: one written into the YAML stays selectable. */
const modelChoices = (provider: unknown, model: string) => [...new Set([...(MODEL_IDS[String(provider)] ?? []), model])];

function collectFields(value: unknown, path: string[], out: FieldDef[] = [], group: Json = {}): FieldDef[] {
  const schema = schemaAt(path);
  const kind = kindOf(value, schema);
  if (kind === 'group') {
    const map = value as Json;
    for (const key of new Set([...Object.keys(map), ...schema.keys])) collectFields(map[key], [...path, key], out, map);
  } else if (kind) {
    // a role's model is picked from what its provider takes; a provider with no list keeps the text field
    const models = isModelField(path) && typeof value === 'string' && MODEL_IDS[String(group.provider)] ? modelChoices(group.provider, value) : undefined;
    const options = models ?? schema.options;
    out.push({ path, id: path.join('.'), label: path.slice(1).map(humanize).join(' · ') || humanize(path[0] ?? ''), description: schema.description, kind: models ? 'enum' : kind, options, optional: schema.optional });
  }
  return out;
}

/** The settings of an effective policy, grouped by its top-level keys. Empty when it is not a map. */
export const policySections = (effective: unknown) => (isMap(effective) ? Object.keys(effective).map((key) => ({ key, fields: collectFields(effective[key], [key]) })) : []);

export function setAt(obj: Json, path: readonly string[], value: unknown): Json {
  const [head = '', ...rest] = path;
  const next = { ...obj };
  if (rest.length) next[head] = setAt(isMap(obj[head]) ? obj[head] : {}, rest, value);
  else if (value === undefined) delete next[head];
  else next[head] = value;
  return next;
}
export const getAt = (obj: unknown, path: readonly string[]) => path.reduce<unknown>((v, key) => (isMap(v) ? v[key] : undefined), obj);

/** The provider picked for the role a model field belongs to, in the policy as it is being edited. Undefined for any other field. */
export const providerFor = (effective: unknown, path: readonly string[]): string | undefined => {
  const provider = isModelField(path) ? getAt(effective, [...path.slice(0, -1), 'provider']) : undefined;
  return typeof provider === 'string' ? provider : undefined;
};
/** The choices of a field as it is shown. The models of a role follow `provider` (see `providerFor`), saved or not: the field list itself only changes with the server's document. */
export const optionsFor = (def: Pick<FieldDef, 'kind' | 'options'>, value: unknown, provider: string | undefined): string[] | null =>
  provider === undefined || def.kind !== 'enum' || typeof value !== 'string' ? def.options : modelChoices(provider, value);
/**
 * `setAt` for a field of the editors. A role that moves to another provider takes that provider's own default model:
 * the one it had is not a model there.
 */
export function setField(obj: Json, path: readonly string[], value: unknown): Json {
  const next = setAt(obj, path, value);
  if (path[0] !== 'models' || path.at(-1) !== 'provider') return next;
  const model = [...path.slice(0, -1), 'model'];
  const current = getAt(next, model);
  return typeof current === 'string' && current !== 'default' && !MODEL_IDS[String(value)]?.includes(current) ? setAt(next, model, 'default') : next;
}

/** The text a field shows for `value`. */
export const toDraft = (kind: FieldKind, value: unknown): string => (value === undefined ? '' : kind === 'lines' ? (value as string[]).join('\n') : kind === 'json' ? JSON.stringify(value, null, 2) : String(value));

/** What typed text means for a field; an `error` means the text never reaches the document. */
export function parseDraft(def: Pick<FieldDef, 'kind' | 'optional'>, text: string): { value: unknown; error: string | null } {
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

/**
 * The YAML to save for the edited fields. `globalEffective` is null for the global policy; for a repository it is
 * the global effective policy, and only what differs from it is written to the repository's override.
 */
export const structuredYaml = (effective: unknown, globalEffective: unknown) => toYaml(globalEffective === null ? effective : (changedFrom(effective, globalEffective) ?? {}));
