import { describe, expect, it } from 'vitest';
import { combineRecords } from './resolutions';

const block = (left: string, right: string, base: string[] = []) => [
  '<<<<<<< HEAD', left, '||||||| common', ...base, '=======', right, '>>>>>>> main', '',
].join('\n');

describe('shared documentation', () => {
  it('preserves both sets of keyed entries and the original line endings', () => {
    const text = block('- A: Alpha\n- B: Beta', '- C: Gamma').replaceAll('\n', '\r\n');
    expect(combineRecords(text)).toBe('- C: Gamma\r\n- A: Alpha\r\n- B: Beta\r\n');
  });

  it('combines independent edits and preserves a deletion of an unchanged neighbor', () => {
    const base = ['| Overlay | open |', '| Device | open |', '| Variable | open |'];
    const left = '| Overlay | done |\n| Device | open |\n| Variable | open |';
    const right = '| Overlay | open |\n| Variable | done |';
    expect(combineRecords(block(left, right, base))).toBe('| Overlay | done |\n| Variable | done |\n');
  });

  it.each([
    block('| A | yes |', '| **a** | no |'),
    block('| A | yes |', '| A | no |', ['| A | maybe |']),
    block('| A | yes |', '| B | no |', ['| A | maybe |', '| B | no |']),
    block('| B | no |\n| A | yes |', '| A | new |\n| B | no |', ['| A | yes |', '| B | no |']),
    block('| A | yes |', '| B | no |', ['| C | maybe |']),
    block('- A: Alpha', '- B: Beta') + '- A: Old\n',
    block('- A: Alpha', '| B | beta |'),
    block('| A | yes |', '| B | no | extra |'),
    block('12 complete', '14 complete'),
    block('- A: Alpha', '- B: Beta') + '<<<<<<< HEAD\n',
    block('- A: Alpha', '- B: Beta') + block('- C: New', '- B: Duplicate'),
    block('- A: Alpha', '- B: Beta', ['- D: Deleted']),
    block('- A: Alpha', '- B: Beta').replace('||||||| common\n', ''),
  ])('leaves ambiguous input untouched (%#)', (text) => {
    expect(combineRecords(text)).toBeNull();
  });
});
