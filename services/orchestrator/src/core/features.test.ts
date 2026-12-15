import { describe, expect, it } from 'vitest';
import { HELD_REASON } from '@craftops/contracts';
import type { PlanOutput } from '@craftops/contracts';
import { withoutIssue } from './prompts';
import { REPO, USER, gate, harness } from './testing';
import type { Harness } from './testing';

const features = (h: Harness) => h.tasks().filter((t) => t.kind === 'feature');
const roadmap = (h: Harness, number = 1) => h.task(number, 'roadmap');
/** Asks for the roadmap of the harness's repository to be read. */
const read = (h: Harness) => h.core.readRoadmap(h.core.repos()[0]!.id, USER);

describe('features from the roadmap documents', () => {
  it('reads the documents in a read-only checkout and lists what is open as tasks that wait to be picked, without touching GitHub', async () => {
    const h = harness();
    // the repository works by itself: features still wait for a person
    await h.enable();
    const asked = read(h);
    expect(asked).toEqual({ taskId: roadmap(h).id, ok: true, error: null });
    expect(roadmap(h)).toMatchObject({ state: 'discovered', title: 'Find features in the roadmap documents', author: USER.id });
    // one reading at a time
    expect(read(h)).toMatchObject({ ok: false, error: 'The roadmap of this repository is already being read.' });
    await h.settle();

    expect(h.codex.calls).toHaveLength(1);
    expect(h.codex.calls[0]).toMatchObject({ role: 'plan', model: 'gpt-6.2-astra', reasoningEffort: 'high', readOnly: true, cwd: expect.stringContaining(roadmap(h).id) });
    expect(h.codex.calls[0]!.prompt).toContain('Roadmap of acme/app\n\nNo documents are named: find them yourself.');
    expect(roadmap(h)).toMatchObject({ state: 'closed', stateReason: 'Found 2 features in ROADMAP.md. Pick the ones to work on.', plan: expect.stringContaining('Read ROADMAP.md') });
    expect(features(h).map((t) => [t.number, t.title, t.state, t.stateReason, t.startedAt])).toEqual([
      [1, 'Export the canvas as PNG', 'discovered', HELD_REASON, null],
      [2, 'Keyboard shortcuts for zoom', 'discovered', HELD_REASON, null],
    ]);
    expect(features(h)[0]).toMatchObject({ brief: expect.stringMatching(/^Add an Export action[^]*\n\nSource: ROADMAP\.md$/), url: 'https://github.com/acme/app/blob/main/ROADMAP.md', author: USER.id });
    expect(h.github.publications()).toEqual([]);
    expect(h.eventTypes()).toEqual(expect.arrayContaining(['roadmap.requested', 'roadmap.read']));
  });

  it('builds a picked feature like an issue, on its own branch, with a pull request that points at no issue', async () => {
    const h = harness();
    await h.enable();
    // an issue with the number the feature counts for itself: the two must not be mixed up
    h.issue('Unrelated bug');
    read(h);
    await h.settle();
    const [first, second] = features(h);
    expect(h.core.taskAction(first!.id, { action: 'start' }, USER).ok).toBe(true);
    await h.settle();

    const done = h.task(1, 'feature');
    expect(done).toMatchObject({ state: 'waiting_ci', branch: 'agent/feature-1-export-the-canvas-as-png', prNumber: expect.any(Number) });
    const implement = h.claude.calls.find((c) => c.role === 'implement' && c.prompt.startsWith('Feature 1 in acme/app'))!;
    expect(implement.prompt).toContain('Add an Export action that saves the current canvas as a PNG file.');
    const opened = h.github.publications().filter((c) => c.method === 'createDraftPr').map((c) => c.args[1] as { head: string; title: string; body: string });
    const pr = opened.find((p) => p.head === done.branch)!;
    expect(pr.title).toBe('Export the canvas as PNG');
    expect(pr.body).not.toMatch(/#\d|Closes/);
    // the issue's own pull request still names its issue
    expect(opened.find((p) => p.head !== done.branch)!.body).toMatch(/^Closes #1\n/);
    // the feature nobody picked is where it was
    expect(h.task(second!.number, 'feature')).toMatchObject({ state: 'discovered', startedAt: null });

    // merged on GitHub: the feature is done, like an issue's pull request
    h.github.setChecks(REPO, done.headSha!, [{ name: 'ci/test' }]);
    await h.settle();
    h.github.merge(REPO, done.prNumber!);
    await h.settle();
    expect(h.task(1, 'feature').state).toBe('completed');
  });

  it('reads the documents the rules name, and lists nothing twice', async () => {
    const h = harness();
    h.policy('features:\n  documents:\n    - docs/parity.md\n    - TODO.md\n');
    await h.enable('draft_pr', false);
    const listed: PlanOutput = {
      areas: [],
      documents: ['docs/parity.md'],
      features: [
        { title: 'Blend modes', brief: 'Add multiply and screen.', source: 'docs/parity.md', milestone: null, issue: null },
        { title: '  blend   MODES ', brief: 'The same again.', source: 'docs/parity.md', milestone: null, issue: null },
        { title: 'No brief', brief: ' ', source: 'docs/parity.md', milestone: null, issue: null },
        { title: 'Odd source', brief: 'Something.', source: '../../etc/passwd', milestone: null, issue: null },
        // the documents' milestone goes in front of the title, once, and only when it is a short plain name
        { title: 'Grid rows', brief: 'Rows share the space.', source: 'docs/parity.md', milestone: ' M2 ', issue: null },
        { title: 'M2: Grid columns', brief: 'Columns too.', source: 'docs/parity.md', milestone: 'M2', issue: null },
        { title: 'Guides', brief: 'Drag from the rulers.', source: 'docs/parity.md', milestone: 'see the\nroadmap', issue: null },
        // tracked already, under the title it had before milestones were named
        { title: 'Blend modes', brief: 'Once more.', source: 'docs/parity.md', milestone: 'M4', issue: null },
      ],
      summary: 'Read docs/parity.md.',
    };
    h.codex.script.plan = { output: listed };
    read(h);
    await h.settle();
    expect(h.codex.calls[0]!.prompt).toContain('Read exactly these documents:\n- docs/parity.md\n- TODO.md');
    expect(features(h).map((t) => [t.number, t.title, t.url])).toEqual([
      [1, 'Blend modes', 'https://github.com/acme/app/blob/main/docs/parity.md'],
      // a path that is not a plain path never becomes a link
      [2, 'Odd source', 'https://github.com/acme/app'],
      [3, 'M2: Grid rows', 'https://github.com/acme/app/blob/main/docs/parity.md'],
      [4, 'M2: Grid columns', 'https://github.com/acme/app/blob/main/docs/parity.md'],
      [5, 'Guides', 'https://github.com/acme/app/blob/main/docs/parity.md'],
    ]);
    expect(features(h)[2]!.brief).toBe('Rows share the space.\n\nMilestone: M2\n\nSource: docs/parity.md');

    // read again: what is tracked is named in the request, and comes back as nothing new
    read(h);
    await h.settle();
    expect(h.codex.calls[1]!.prompt).toMatch(/Feature 1 Blend modes\nFeature 2 Odd source/);
    expect(roadmap(h, 2)).toMatchObject({ state: 'closed', stateReason: 'Nothing new was found in docs/parity.md' });
    expect(features(h)).toHaveLength(5);

    h.codex.script.plan = { output: { documents: [], features: [], summary: 'There is no such document.' } };
    read(h);
    await h.settle();
    expect(roadmap(h, 3).stateReason).toBe('No roadmap, parity, TODO or plan document was found');
  });

  it('looks at what is open on GitHub, and ties a feature to the issue that asks for it', async () => {
    const h = harness();
    // features only: the rules take on neither issues nor pull requests
    h.policy('eligibility:\n  workflows:\n    issues: false\n    communityPrs: false\n');
    await h.enable('draft_pr', false);
    const asked = h.issue('Please add PNG export', { body: 'I need PNG files for my slides.' });
    const theirs = h.pr('Zoom shortcuts').number;
    const feature = (title: string, issue: number | null) => ({ title, brief: `Build: ${title}.`, source: 'ROADMAP.md', milestone: null, issue });
    h.codex.script.plan = {
      // two steps for one issue, a number that is no open issue, and the number of a pull request
      output: { documents: ['ROADMAP.md'], summary: 'Read ROADMAP.md.', features: [feature('Export the canvas as PNG', asked), feature('Export presets', asked), feature('Rulers', 999), feature('Guides', theirs)] },
    };
    read(h);
    await h.settle();
    expect(h.codex.calls[0]!.prompt).toContain(`#${theirs} (pull request) Zoom shortcuts\n#${asked} (issue) Please add PNG export`);
    // the last step finishes the issue; a number that is not an open issue is dropped
    expect(features(h).map((t) => [t.title, t.closesIssue])).toEqual([['Export the canvas as PNG', null], ['Export presets', asked], ['Rulers', null], ['Guides', null]]);
    expect(h.tasks().filter((t) => t.kind === 'issue' || t.kind === 'pr_review')).toEqual([]);

    expect(h.core.taskAction(h.task(2, 'feature').id, { action: 'start' }, USER).ok).toBe(true);
    await h.settle();
    const done = h.task(2, 'feature');
    expect(done.state).toBe('waiting_ci');
    const implement = h.claude.calls.find((c) => c.role === 'implement')!;
    expect(implement.prompt).toContain(`The open issue that asks for this, #${asked} "Please add PNG export":\nI need PNG files for my slides.`);
    const pr = h.github.publications().find((c) => c.method === 'createDraftPr')!.args[1] as { body: string };
    expect(pr.body).toMatch(new RegExp(`^Closes #${asked}\n`));

    // issues are switched on later: the one the feature answers is not taken on a second time
    h.policy('eligibility:\n  workflows:\n    communityPrs: false\n');
    await h.settle();
    expect(h.tasks().filter((t) => t.kind === 'issue')).toEqual([]);
    expect(h.core.events({ limit: 500 }).map((e) => e.message)).toContain(`#${asked} was not picked up: Feature 2 already covers this issue`);

    // read again: an issue a feature answers, or that is a task here, gets no second feature
    const tracked = h.issue('Add a ruler tool');
    await h.settle();
    expect(h.task(tracked).state).toBe('discovered');
    h.codex.script.plan = { output: { documents: ['ROADMAP.md'], summary: 'Read again.', features: [feature('PNG export, again', asked), feature('Ruler tool', tracked), feature('Snapping', null)] } };
    read(h);
    await h.settle();
    expect(features(h).map((t) => [t.number, t.title]).sort()).toEqual([[1, 'Export the canvas as PNG'], [2, 'Export presets'], [3, 'Rulers'], [4, 'Guides'], [5, 'Snapping']]);
  });

  it('refuses a repository that is not enabled, and can be cancelled while it reads', async () => {
    const h = harness();
    await h.core.syncRepos(USER);
    expect(read(h)).toEqual({ taskId: '', ok: false, error: 'Enable this repository first.' });
    expect(h.core.readRoadmap('no-such-repo', USER)).toMatchObject({ ok: false, error: 'Repository not found' });

    await h.enable();
    const held = gate();
    h.codex.script.plan = { until: held.promise };
    const { taskId } = read(h);
    await h.pump(6);
    expect(h.detail(1, 'roadmap').runs[0]).toMatchObject({ role: 'plan', status: 'running' });
    expect(h.core.taskAction(taskId, { action: 'cancel' }, USER).ok).toBe(true);
    held.open();
    await h.settle();
    expect(roadmap(h).state).toBe('cancelled');
    expect(features(h)).toEqual([]);
    // chat is for work that is built here
    expect(await h.core.sendMessage(taskId, { text: 'hello', now: false, attachments: [] }, USER, 'tester')).toMatchObject({ ok: false });
  });

  it('takes what a template says about an issue out of a feature’s commit and pull request', () => {
    expect(withoutIssue('{type}: {summary} (#{issue})')).toBe('{type}: {summary}');
    expect(withoutIssue('{summary} #{issue}')).toBe('{summary} ');
    expect(withoutIssue('Closes #{issue}\n\n{summary}\n\n## Review\n{review}')).toBe('{summary}\n\n## Review\n{review}');
    expect(withoutIssue('{summary}\n\nFixes #{issue}')).toBe('{summary}\n\n');
    expect(withoutIssue('{summary}')).toBe('{summary}');
  });
});
