import { describe, expect, it } from 'vitest';
import { fuzzyFilter, fuzzyScore } from './fuzzy';
import { createShortcutHandler, isEditable, type Shortcut } from './shortcuts';

const SHORTCUTS: Shortcut[] = [
  { keys: 'mod+k', action: 'palette', label: '' },
  { keys: 'mod+shift+p', action: 'pause-toggle', label: '' },
  { keys: '/', action: 'search', label: '' },
  { keys: '?', action: 'shortcuts', label: '' },
  { keys: 'Escape', action: 'escape', label: '' },
  { keys: 'g t', action: 'navigate:tasks', label: '' },
  { keys: 'g o', action: 'navigate:overview', label: '' },
];
const input = { tagName: 'INPUT' };

describe('createShortcutHandler', () => {
  it('resolves single keys and modifier combinations', () => {
    const on = createShortcutHandler(SHORTCUTS);
    expect(on({ key: '/' })).toBe('search');
    expect(on({ key: '?', shiftKey: true })).toBe('shortcuts');
    expect(on({ key: 'k', ctrlKey: true })).toBe('palette');
    expect(on({ key: 'K', metaKey: true })).toBe('palette');
    expect(on({ key: 'P', ctrlKey: true, shiftKey: true })).toBe('pause-toggle');
    expect(on({ key: 'p', ctrlKey: true })).toBeNull();
    expect(on({ key: 'k' })).toBeNull();
    expect(on({ key: 'k', ctrlKey: true, altKey: true })).toBeNull();
  });

  it('completes a g-chord within the window and drops it after', () => {
    let now = 0;
    const on = createShortcutHandler(SHORTCUTS, () => now);
    expect(on({ key: 'g' })).toBeNull();
    expect(on({ key: 't' })).toBe('navigate:tasks');
    // the chord is consumed: a second t alone does nothing
    expect(on({ key: 't' })).toBeNull();
    expect(on({ key: 'g' })).toBeNull();
    now = 5000;
    expect(on({ key: 'o' })).toBeNull();
    // an unrelated key after g falls through to its own binding
    on({ key: 'g' });
    expect(on({ key: '/' })).toBe('search');
  });

  it('never fires single keys while typing, but Escape and modifier shortcuts still work', () => {
    const on = createShortcutHandler(SHORTCUTS);
    expect(on({ key: '/', target: input })).toBeNull();
    expect(on({ key: 'g', target: input })).toBeNull();
    expect(on({ key: 't', target: input })).toBeNull();
    expect(on({ key: 'Escape', target: input })).toBe('escape');
    expect(on({ key: 'k', ctrlKey: true, target: input })).toBe('palette');
    expect(isEditable({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditable({ tagName: 'BUTTON' })).toBe(false);
  });
});

describe('fuzzy search', () => {
  it('prefers contiguous and earlier matches and rejects non-matches', () => {
    expect(fuzzyScore('zoom', 'Fix zoom')).toBeGreaterThan(fuzzyScore('zoom', 'z-order of overlay menus'));
    expect(fuzzyScore('fix', 'Fix zoom')).toBeGreaterThan(fuzzyScore('fix', 'Hotfix'));
    expect(fuzzyScore('xyz', 'Fix zoom')).toBe(-1);
    expect(fuzzyFilter('gt', ['Go to Tasks', 'Pause', 'Toggle theme'], (s) => s)).toEqual(['Go to Tasks', 'Toggle theme']);
    expect(fuzzyFilter('', ['a', 'b', 'c'], (s) => s, 2)).toEqual(['a', 'b']);
  });
});
