import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DEFAULT_POLICY_YAML, resolvePolicy } from './index';

it('the shipped FigCraft example override is a valid policy', () => {
  const result = resolvePolicy(DEFAULT_POLICY_YAML, readFileSync(new URL('../../../infra/examples/figcraft.policy.yaml', import.meta.url), 'utf8'));
  expect(result).toMatchObject({ ok: true });
  if (result.ok) expect(result.policy.validation.commands.map((c) => c.name)).toEqual(['install', 'lint', 'typecheck', 'test', 'build']);
});
