import { describe, expect, it } from 'vitest';
import { itemRefStatus, parseItemRef } from './api';

describe('naming an issue or pull request', () => {
  it('reads a number, a #number or a link to an issue or pull request', () => {
    expect(parseItemRef(' 3553 ')).toEqual({ number: 3553, slug: null });
    expect(parseItemRef('#3553')).toEqual({ number: 3553, slug: null });
    expect(parseItemRef('https://github.com/storytold/figcraft/issues/3553')).toEqual({ number: 3553, slug: 'storytold/figcraft' });
    expect(parseItemRef('github.com/storytold/figcraft/pull/12/files?diff=split')).toEqual({ number: 12, slug: 'storytold/figcraft' });
    expect(parseItemRef('https://github.com/storytold/figcraft/issues/3553#issuecomment-1')).toEqual({ number: 3553, slug: 'storytold/figcraft' });
    for (const bad of ['', 'abc', '0', '#', '12a', 'https://gitlab.com/a/b/issues/1', 'https://github.com/a/b/commit/1', '99999999999999999999']) expect(parseItemRef(bad)).toBeNull();
  });

  it('says where the item stands, and picks the repository a link names', () => {
    const slugs = new Map([['storytold/figcraft', 'fig'], ['storytold/loopcraft', 'loop']]);
    const tasks = [{ repoId: 'fig', kind: 'issue' as const, number: 3553, title: 'Sidebars', state: 'cancelled' as const }, { repoId: 'loop', kind: 'pr_review' as const, number: 7, title: 'Tempo', state: 'reviewing' as const }];
    expect(itemRefStatus('3553', 'fig', tasks, slugs)).toEqual({ number: 3553, repoId: 'fig', note: '#3553 Sidebars, cancelled: it is picked up again', problem: null });
    expect(itemRefStatus('https://github.com/Storytold/Loopcraft/pull/7', 'fig', tasks, slugs)).toEqual({ number: 7, repoId: 'loop', note: '#7 Tempo, reviewing', problem: null });
    expect(itemRefStatus('#8', 'loop', tasks, slugs)).toMatchObject({ number: 8, note: 'Not in the task list yet: it is read from GitHub.', problem: null });
    expect(itemRefStatus('8', '', tasks, slugs)).toMatchObject({ number: 8, problem: 'Pick a repository' });
    expect(itemRefStatus('https://github.com/other/app/issues/1', 'fig', tasks, slugs)).toMatchObject({ number: null, problem: 'other/app is not an enabled repository' });
    expect(itemRefStatus('  ', 'fig', tasks, slugs).problem).toBe('Name an issue or pull request');
    expect(itemRefStatus('nope', 'fig', tasks, slugs).problem).toBe('Type a number, or paste a link to an issue or pull request');
  });
});
