import { ReferenceApp, type PlanOutput } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';
import { compareEvidence, gapKey } from './comparison';
import { harness, USER } from './testing';

const reference = { product: 'Example Studio', focus: 'Vector export' };
const documents = ['https://docs.example.com/export', 'https://docs.example.com/releases'];
const tools = [{ name: 'WebSearch', summary: 'Example Studio export' }, { name: 'WebSearch', summary: 'Example Studio release notes' }];
const gap = { title: 'Export SVG layers', brief: 'The reference preserves layers. Add their names to src/export.ts and test round trips.', source: documents[0]!, issue: 123, milestone: 'M1' };
const output: PlanOutput = { documents, areas: [], features: [gap], summary: 'Checked the export panel. Mobile behavior remains unverified.' };

describe('reference comparisons', () => {
  it('recognizes repeated proposals across scans and PRs while preserving distinct workflows', () => {
    const expected = gapKey('Add SVG layer export');
    for (const title of ['Implement SVG layer export', 'feat(export): SVG layer export (#45)', 'M4: SVG layer-export', 'SVG   layer export!']) {
      expect(gapKey(title)).toBe(expected);
    }
    expect(gapKey('Add SVG layer import')).not.toBe(expected);
    expect(gapKey('Add SVG layer export on iOS')).not.toBe(expected);
  });

  it('compares in a restricted checkout, lists only sourced gaps and never starts them or closes issues automatically', async () => {
    const h = harness();
    h.policy('screen:\n  control: true\neligibility:\n  workflows:\n    issues: false\n');
    await h.enable();
    const repo = h.core.repos()[0]!;
    const issue = h.issue('A different request');
    h.pr('Already in a PR');
    const compare = () => h.core.readRoadmap(repo.id, USER, reference);
    h.codex.script.plan = { tools, output: { ...output, features: [
      { ...gap, issue }, { ...gap, title: ' Export   SVG layers ' }, { ...gap, title: 'Already in a PR' },
      { ...gap, title: 'No citation', source: 'https://other.example.com/fake' },
    ] } };
    const { taskId } = compare();
    expect(compare().ok).toBe(false);
    await h.settle();
    const request = h.codex.calls.find((call) => call.role === 'plan')!;
    expect(request).toMatchObject({ model: 'gpt-6.2-astra', reasoningEffort: 'high', readOnly: true, research: true, web: true, resumeSession: null });
    expect(request.screen || request.projectSetup).toBeFalsy();
    expect(request.prompt).toContain('Example Studio\nVector export');
    expect(request.system).toContain('distinct web searches');
    const report = h.core.taskDetail(taskId)!;
    expect(report.task.state).toBe('closed');
    expect(report.task.plan).toContain('Export SVG layers [1]');
    expect(report.task.plan).toContain(documents[1]);
    expect(report.task.plan).toContain('2 searches');
    const features = () => h.tasks().filter((task) => task.kind === 'feature');
    expect(features()).toHaveLength(1);
    expect(features()[0]).toMatchObject({ title: gap.title, startedAt: null, state: 'discovered', closesIssue: null, url: 'https://github.com/acme/app', brief: expect.stringContaining(documents[0]!) });
    expect(report.timeline.find((event) => event.type === 'roadmap.compared')?.data.featureIds).toEqual([features()[0]!.id]);
    expect(compare().ok).toBe(true);
    await h.settle();
    expect(features()).toHaveLength(1);
    expect(h.github.publications()).toEqual([]);
  });

  it('does not turn a model answer without actual searches into a report or a backlog', async () => {
    const h = harness();
    await h.enable();
    h.codex.script.plan = { output, tools: [tools[0]!, tools[0]!] };
    h.core.readRoadmap(h.core.repos()[0]!.id, USER, reference);
    await h.settle();
    expect(h.task(1, 'roadmap')).toMatchObject({ state: 'blocked', stateReason: expect.stringContaining('Two distinct web searches') });
    expect(h.tasks().some((task) => task.kind === 'feature')).toBe(false);
  });

  it('honors web policy at submission and dispatch', async () => {
    const h = harness();
    await h.enable();
    const compare = () => h.core.readRoadmap(h.core.repos()[0]!.id, USER, reference);
    h.policy('web:\n  access: false\n');
    expect(compare()).toMatchObject({ ok: false, error: expect.stringContaining('Web access') });
    h.policy('web:\n  access: true\n');
    expect(compare().ok).toBe(true);
    h.policy('web:\n  access: false\n');
    await h.settle();
    expect(h.task(1, 'roadmap').state).toBe('blocked');
    expect(h.codex.calls).toHaveLength(0);
  });

  it('requires distinct pages and rejects malformed requests and citations', () => {
    for (const product of ['', 'A\nB', 'a'.repeat(101)]) expect(ReferenceApp.safeParse({ product }).success).toBe(false);
    const invalid = ['file:///tmp/x', 'http://example.org', 'https://localhost/api', 'https://user@example.com', 'https://192.168.0.1', 'https://site.local/private'];
    expect(compareEvidence({ ...output, documents: [...invalid, documents[0]!, documents[0] + '#a'] }, 3).error).toBeTruthy();
    expect(compareEvidence({ ...output, features: invalid.map((source) => ({ ...gap, source })) }, 3).features).toEqual([]);
    expect(compareEvidence({ ...output, features: [] }, 2).error).toBeNull();
  });
});
