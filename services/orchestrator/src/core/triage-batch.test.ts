import { describe, expect, it } from 'vitest';
import type { DiscussionEntry, Repo, WorkItem } from '@craftops/contracts';
import { createTriageBatch } from './triage-batch';
import { triagePrompt } from './prompts';

const subject = {
  number: 400, title: 'Missing cloud sync', repoId: 'acme--editor', kind: 'issue' as const,
  state: 'discovered' as const, attempts: 0, closesIssue: null,
};
const item = { kind: subject.kind, number: subject.number, title: subject.title, labels: ['agent'], body: 'Sync an offline folder.' };
const tracked = Array.from({ length: 130 }, (_, i) => ({ ...subject, number: i + 1, title: 'Improve cloud account preferences ' + (i + 1) }));

describe('shared triage title index', () => {
  it('keeps the full small list, restricted to open siblings in the same repository and number space', () => {
    const choose = createTriageBatch();
    const rows = [
      ...tracked.slice(0, 48), subject,
      { ...subject, number: 60, repoId: 'elsewhere' },
      { ...subject, number: 61, kind: 'feature' as const },
      { ...subject, number: 62, state: 'closed' as const },
    ];
    expect(choose(subject, item, rows, [], []).map((t) => t.number)).toEqual(tracked.slice(0, 48).map((t) => t.number));
  });

  it('keeps older close matches, forward and reverse references, and recent titles on a large backlog', () => {
    const choose = createTriageBatch();
    const repo = { name: 'editor', owner: 'acme' } as Repo;
    const issue = { ...item, title: 'Missing cloud sync after #303', body: 'Depends on issue 304 and https://github.com/acme/editor/issues/305. Sync offline folders.' } as WorkItem;
    const rows = [
      { ...subject, number: 301, title: 'Sync offline folders with the cloud', brief: 'OTHER PRIVATE ISSUE BODY' },
      { ...subject, number: 302, title: 'Depends on #400' },
      { ...subject, number: 303, title: 'Unrelated work' },
      { ...subject, number: 304, title: 'Alternate flow' },
      { ...subject, number: 305, title: 'Alternate settings' },
      { ...subject, number: 306, title: issue.title },
      ...tracked,
    ];
    const selected = choose(subject, issue, [...rows, subject], [], []);
    const numbers = selected.map((t) => t.number);
    expect(numbers).toHaveLength(32);
    expect(numbers).toContain(301);
    expect(numbers).toEqual(expect.arrayContaining([302, 303, 304, 305, 306, 129, 130]));
    expect(numbers).not.toContain(400);
    const prompt = triagePrompt(issue, repo, selected);
    expect(prompt).toContain(issue.body);
    expect(prompt).not.toContain('OTHER PRIVATE ISSUE BODY');
    expect(prompt.length).toBeLessThan(triagePrompt(issue, repo, rows).length / 2);
  });

  it('reuses title records across concurrent siblings and invalidates on renames and closures', () => {
    const choose = createTriageBatch();
    const rows = [subject, ...tracked];
    const first = choose(subject, item, rows, [], []);
    const other = { ...subject, number: 3 };
    const sameBatch = choose(other, { ...item, number: 3 }, rows.map((t) => ({ ...t })), [], []);
    const shared = first.find((t) => t.number === 130);
    expect(shared).toBeDefined();
    expect(sameBatch.find((t) => t.number === 130)).toBe(shared);
    expect(sameBatch.some((t) => t.number === 3)).toBe(false);
    const renamed = rows.map((t) => t.number === 130 ? { ...t, title: 'New name' } : t);
    expect(choose(subject, item, renamed, [], [])).toContainEqual({ number: 130, title: 'New name' });
    const closed = renamed.map((t) => t.number === 130 ? { ...t, state: 'completed' as const } : t);
    expect(choose(subject, item, closed, [], []).some((t) => t.number === 130)).toBe(false);
  });

  it('preserves explicit references beyond the shortlist for numbered roadmap features', () => {
    const choose = createTriageBatch();
    const feature = { ...subject, kind: 'feature' as const };
    const features = tracked.map((t) => ({ ...t, kind: feature.kind }));
    const refs = features.slice(40, 82).map((t) => t.number);
    const manual = { ...item, kind: feature.kind, body: refs.map((n) => 'Feature ' + n).join(', ') };
    expect(choose(feature, manual, features, [], [])).toHaveLength(features.length);
    const selected = choose(feature, { ...manual, body: manual.body + '\n\nSource: ROADMAP.md' }, [...tracked, ...features], [], []);
    expect(selected.map((t) => t.number)).toEqual(expect.arrayContaining(refs));
    expect(selected.length).toBeLessThan(features.length);
  });

  it('leaves chats, comments, attachments, sensitive contexts, ambiguous queries and retries intact', () => {
    const choose = createTriageBatch();
    const full = tracked.map((t) => ({ number: t.number, title: t.title }));
    expect(choose(subject, item, tracked, [{ text: 'See #65', files: [], fresh: true }], [])).toEqual(full);
    expect(choose(subject, item, tracked, [{ text: '', files: ['image.png'], fresh: true }], [])).toEqual(full);
    expect(choose(subject, item, tracked, [], [{ body: 'Needs #66' } as DiscussionEntry])).toEqual(full);
    for (const body of ['Update credentials', 'See ![screenshot](link)', 'See https://github.com/user-attachments/assets/abc']) {
      expect(choose(subject, { ...item, body }, tracked, [], [])).toEqual(full);
    }
    expect(choose(subject, { ...item, title: 'Help' }, tracked, [], [])).toEqual(full);
    expect(choose({ ...subject, attempts: 1 }, item, tracked, [], [])).toEqual(full);
    expect(choose({ ...subject, state: 'queued' }, item, tracked, [], [])).toEqual(full);
    expect(choose({ ...subject, closesIssue: 42 }, item, tracked, [], [])).toEqual(full);
  });
});
