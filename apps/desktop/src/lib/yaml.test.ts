import { DEFAULT_POLICY } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';
// test-only: the server's own YAML parser proves the output reads back as the same data
import { parse } from 'yaml';
import { changedFrom, toYaml } from './yaml';

describe('toYaml', () => {
  it('writes nested maps, lists and scalars', () => {
    expect(toYaml({ a: 1, b: { c: true, d: ['x', 'z'] }, e: null })).toBe('a: 1\nb:\n  c: true\n  d:\n    - x\n    - z\ne: null\n');
  });

  it('writes lists of maps with the dash on the first key', () => {
    expect(toYaml({ commands: [{ name: 'test', run: 'pnpm test', required: true }] })).toBe('commands:\n  - name: test\n    run: "pnpm test"\n    required: true\n');
  });

  it('quotes every string that is not plainly safe', () => {
    expect(toYaml({ 'priority: urgent': 0 })).toBe('"priority: urgent": 0\n');
    expect(toYaml(['true', 'null', '12', '', 'release/*', 'a\nb', '# not a comment', 'craftops/'])).toBe('- "true"\n- "null"\n- "12"\n- ""\n- "release/*"\n- "a\\nb"\n- "# not a comment"\n- craftops/\n');
  });

  it('writes empty collections inline', () => {
    expect(toYaml({ perProvider: {}, commands: [] })).toBe('perProvider: {}\ncommands: []\n');
    expect(toYaml({})).toBe('{}\n');
  });

  it('round-trips the shipped policy through a real YAML parser', () => {
    expect(parse(toYaml(DEFAULT_POLICY))).toEqual(DEFAULT_POLICY);
  });

  it('round-trips awkward strings and nesting', () => {
    const value = { 'key with: colon': ['- dash', '{brace}', "it's", '"quoted"', ' padded ', '1e3', '~'], nested: [[1, 2], [{ a: [] }]], multi: 'line one\nline two\n' };
    expect(parse(toYaml(value))).toEqual(value);
  });
});

describe('changedFrom', () => {
  const base = { concurrency: { global: 2, perRepo: 2 }, labels: ['a', 'b'], review: { required: true } };

  it('is undefined when nothing differs', () => {
    expect(changedFrom(structuredClone(base), base)).toBeUndefined();
  });

  it('keeps only the changed leaves, and replaces lists whole', () => {
    expect(changedFrom({ ...base, concurrency: { global: 4, perRepo: 2 }, labels: ['a'] }, base)).toEqual({ concurrency: { global: 4 }, labels: ['a'] });
  });

  it('keeps keys the base does not have', () => {
    expect(changedFrom({ ...base, review: { required: true, extra: 1 } }, base)).toEqual({ review: { extra: 1 } });
  });
});
