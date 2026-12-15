import { describe, expect, it } from 'vitest';
import { HELD_REASON, NewTask, latestComparison, relatedTasks } from '@craftops/contracts';
import { REPO, USER, gate, harness } from './testing';

const goal = 'Add keyboard zoom and export options.\nKeep existing shortcuts working.';
const request = (repoId: string) => NewTask.parse({ type: 'plan', repoId, text: goal });
const zoom = {
  title: 'Keyboard zoom shortcuts', goal: 'Support zoom without the mouse. Keep existing shortcuts working.',
  scope: 'Use the shortcut registry in src/commands.ts.', prerequisite: null,
  acceptance: 'Zoom in and out with the keyboard, except while typing.', tests: 'Test focused text fields and the canvas in commands.test.ts.',
};
const png = { ...zoom, title: 'Export PNG images', goal: 'Save the canvas to a PNG file.', scope: 'Update src/export.ts.', prerequisite: zoom.title };
const summary = 'Start with keyboard zoom, then export.';

describe('prompt to tasks', () => {
  it('requires a text goal and rejects attachments and issue numbers', () => {
    expect(NewTask.safeParse({ ...request('r'), text: '  ' }).success).toBe(false);
    expect(NewTask.safeParse({ ...request('r'), attachments: [{ name: 'x', data: 'x' }] }).success).toBe(false);
    expect(NewTask.safeParse({ ...request('r'), issue: 123 }).success).toBe(false);
    expect(NewTask.safeParse({ repoId: 'r', type: 'feature', text: goal }).success).toBe(false);
  });

  it('runs one read-only pass, filters duplicates, links the plan and holds every proposal until chosen', async () => {
    const h = harness();
    const repo = await h.enable();
    const hold = gate();
    h.github.addIssue(REPO, { title: 'Export JPEG images', labels: [] });
    h.codex.script.plan = { until: hold.promise, output: { summary, tasks: [
      zoom, png, { ...zoom, title: 'Add keyboard zoom shortcuts' }, { ...png, title: 'Export JPEG images' },
    ] } };
    const made = await h.core.createTask(request(repo.id), USER, 'Phone');
    await h.pump();
    expect(await h.core.createTask(request(repo.id), USER, 'Phone')).toEqual(made);
    hold.open();
    await h.settle();
    const plans = h.codex.calls.filter(c => c.role === 'plan');
    expect(plans).toHaveLength(1);
    const call = plans[0]!;
    expect(call).toMatchObject({ readOnly: true, research: true, resumeSession: null, outputSchema: { required: ['summary', 'tasks'] } });
    expect(call.web).toBeFalsy();
    expect(call.screen).toBeFalsy();
    expect(call.prompt).toContain(goal);
    expect(call.prompt).toContain('Export JPEG images');
    expect(call.system).toContain('independently reviewable PRs');
    expect(h.github.publications()).toHaveLength(0);
    const report = h.core.taskDetail(made.taskId)!;
    expect(report.task).toMatchObject({ kind: 'roadmap', state: 'closed', planRequest: goal, plan: summary, brief: null });
    expect(latestComparison(h.tasks(), repo.id)).toBeUndefined();
    const children = h.tasks().filter(t => t.kind === 'feature');
    expect(children.map(t => t.title)).toEqual([zoom.title, png.title]);
    expect(relatedTasks(report.task, report)?.ids).toEqual(children.map(t => t.id));
    for (const child of children) {
      expect(child).toMatchObject({ repoId: repo.id, state: 'discovered', stateReason: HELD_REASON, startedAt: null, closesIssue: null });
      expect(h.core.taskDetail(child.id)!.runs).toHaveLength(0);
    }
    for (const text of [zoom.goal, zoom.scope, zoom.acceptance, zoom.tests]) expect(children[0]!.brief).toContain(text);
    expect(children[1]!.brief).toContain('Start after\n\n' + zoom.title);
    expect(h.core.taskAction(children[0]!.id, { action: 'start' }, USER).ok).toBe(true);
    await h.settle();
    expect(h.task(1, 'feature').state).toBe('waiting_ci');
    expect(h.task(2, 'feature').startedAt).toBeNull();
    expect(h.claude.calls.find(c => c.role === 'implement')?.prompt).toContain(zoom.tests);
    await h.core.stop();
  });

  it('keeps a plan separate from document discovery and rechecks tracked work at completion', async () => {
    const h = harness();
    const repo = await h.enable('draft_pr', false);
    const hold = gate();
    h.codex.script.plan = req => req.prompt.includes('<<<UNTRUSTED GOAL') ?
      { until: hold.promise, output: { summary, tasks: [{ ...zoom, title: 'Keyboard shortcuts for zoom' }] } } : {};
    const made = await h.core.createTask(request(repo.id), USER, 'Laptop');
    expect(h.core.readRoadmap(repo.id, USER).ok).toBe(true);
    await h.pump();
    hold.open();
    await h.settle();
    expect(h.tasks().filter(t => t.kind === 'feature')).toHaveLength(2);
    expect(h.core.taskDetail(made.taskId)?.task.stateReason).toBe('All proposed tasks are already tracked.');
    await h.core.stop();
  });
});
