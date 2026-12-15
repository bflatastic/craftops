import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parityFocus } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';
import { gate, harness, USER } from './testing';
import type { Harness } from './testing';

const MINUTE = 60_000;
const settings = { product: 'Figma', target: 10, autoStart: false };
const features = (h: Harness) => h.tasks().filter((t) => t.kind === 'feature');
const plans = (h: Harness) => h.codex.calls.filter((call) => call.role === 'plan');
const status = (h: Harness) => h.core.repos()[0]!.parityStatus;
const report = (...titles: string[]) => ({
  tools: [{ name: 'web_search', summary: 'Product feature guides' }, { name: 'web_search', summary: 'Product release notes' }],
  output: {
    documents: ['https://docs.example.org/features', 'https://docs.example.org/updates'],
    summary: 'Inspected the relevant controls and tests.',
    features: titles.map((title) => ({ title, source: 'https://docs.example.org/features', brief: `Build and test ${title}.`, issue: null, milestone: null })),
  },
});

describe('continuous reference research', () => {
  it('learns an unfamiliar product on enable, keeps a stable tour and starts fresh when the reference changes', async () => {
    const h = harness();
    const [repo] = await h.core.syncRepos(USER);
    const parity = { product: 'Example Publisher', target: 100, autoStart: false };
    h.core.patchRepo(repo!.id, { enabled: true, parity }, USER);
    const discovery = (name: string, areas: string[]) => {
      const scan = report(name);
      return { ...scan, output: { ...scan.output, areas } };
    };
    h.codex.script.plan = [
      discovery('Preflight', ['Print separation', 'Master pages', 'Print separation', 'https://not-a-heading.example.org']),
      discovery('Bleed marks', ['Master pages', 'Print separation', 'Books']),
      discovery('Link page numbers', []),
      discovery('Photo editing', ['Retouching']),
    ];
    await h.settle();
    expect(status(h)?.areas).toEqual(['Print separation', 'Master pages']);
    for (const [i, area] of ['Print separation', 'Master pages'].entries()) {
      h.clock.advance(5 * MINUTE);
      await h.settle();
      expect(h.task(i + 2, 'roadmap').title).toContain(area);
      expect(plans(h)[i + 1]?.prompt).toContain(area);
    }
    expect(status(h)?.areas).toEqual(['Print separation', 'Master pages', 'Books']);
    h.core.patchRepo(repo!.id, { parity: { ...parity, product: 'Example Photo' } }, USER);
    await h.settle();
    expect(status(h)).toMatchObject({ round: 1, areas: ['Retouching'] });
    expect(features(h).every((task) => !task.startedAt)).toBe(true);
    await h.core.stop();
  });

  it('lets unrelated work continue when the planning provider is out of quota', async () => {
    const h = harness();
    const repo = await h.enable();
    h.core.patchRepo(repo.id, { parity: settings }, USER);
    h.codex.script.plan = { fail: { failureClass: 'quota', retryAfterMs: 86_400_000 } };
    await h.settle();
    expect(h.core.snapshot().server.paused).toBe(false);
    expect(plans(h)).toHaveLength(1);
    h.issue('Fix zoom behavior');
    await h.settle();
    expect(h.claude.calls.some((c) => c.role === 'implement')).toBe(true);
    expect(plans(h)).toHaveLength(1);
    await h.core.stop();
  });

  it('fills only to the target, rotates focus and replaces dismissed work without re-creating it', async () => {
    const h = harness();
    const repo = await h.enable();
    h.core.patchRepo(repo.id, { parity: settings }, USER);
    h.codex.script.plan = report(...Array.from({ length: 12 }, (_, i) => `Workflow ${i}`));
    await h.settle();
    expect(features(h)).toHaveLength(10);
    expect(features(h).every((t) => t.startedAt === null)).toBe(true);
    expect(plans(h)[0]).toMatchObject({ model: 'gpt-6.2-astra', research: true, readOnly: true, web: true });
    expect(status(h)).toMatchObject({ round: 1, taskId: h.task(1, 'roadmap').id, quietRounds: 0, nextAt: new Date(h.clock.now() + 5 * MINUTE).toISOString() });
    h.clock.advance(6 * MINUTE);
    await h.round();
    expect(plans(h)).toHaveLength(1);

    h.core.taskAction(h.task(1, 'feature').id, { action: 'cancel' }, USER);
    h.clock.advance(MINUTE);
    await h.settle();
    expect(features(h).sort((a, b) => a.number - b.number).map((f) => f.title)).toEqual(Array.from({ length: 11 }, (_, i) => `Workflow ${i}`));
    expect(status(h)?.round).toBe(2);
    for (const round of [1, 2]) {
      const area = parityFocus(settings.product, round);
      expect(plans(h)[round - 1]!.prompt).toContain(area);
      expect(h.task(round, 'roadmap').title).toContain(area);
    }
    await h.core.stop();
  });

  it('uses the normal pipeline only for explicitly authorized new work, never for manual proposals', async () => {
    const h = harness();
    const repo = await h.enable();
    h.core.patchRepo(repo.id, { parity: { ...settings, autoStart: true } }, USER);
    h.codex.script.plan = [report('Manual proposal'), report('Scheduled proposal')];
    h.core.readRoadmap(repo.id, USER, { product: settings.product });
    await h.settle();
    expect(h.task(1, 'feature')).toMatchObject({ startedAt: null, state: 'discovered' });
    expect(h.task(2, 'feature')).toMatchObject({ priority: 3, state: 'waiting_ci', prNumber: expect.any(Number) });
    expect(h.detail(2, 'feature').runs.map((r) => r.role)).toEqual(expect.arrayContaining(['implement', 'review', 'validate']));
    expect(plans(h)).toHaveLength(2);
    await h.core.stop();
  });

  it.each([['draft_pr', false], ['read_only', true]] as const)('researches but waits for a person in %s with automatic pickup %s', async (mode, autoStart) => {
    const h = harness();
    const repo = await h.enable(mode, autoStart);
    h.core.patchRepo(repo.id, { parity: { ...settings, autoStart: true } }, USER);
    h.codex.script.plan = report('Proposal');
    await h.settle();
    expect(h.task(1, 'feature')).toMatchObject({ startedAt: null, state: 'discovered' });
    expect(h.github.publications()).toHaveLength(0);
    await h.core.stop();
  });

  it('honors opt-out during research and never grants permission retroactively', async () => {
    const h = harness();
    const repo = await h.enable();
    const hold = gate();
    h.codex.script.plan = { ...report('Proposal'), until: hold.promise };
    const toggle = (autoStart: boolean) => h.core.patchRepo(repo.id, { parity: { ...settings, autoStart } }, USER);
    toggle(true);
    await h.pump();
    expect(plans(h)).toHaveLength(1);
    toggle(false);
    toggle(true);
    hold.open();
    await h.settle();
    expect(h.task(1, 'feature')).toMatchObject({ startedAt: null });
    await h.core.stop();
  });

  it('cancels stale in-flight research on a scope change, disable or loss of web access', async () => {
    const h = harness();
    const repo = await h.enable();
    const hold = gate();
    h.codex.script.plan = { ...report('Stale proposal'), until: hold.promise, ignoreAbort: true };
    h.core.patchRepo(repo.id, { parity: settings }, USER);
    await h.pump();
    h.core.patchRepo(repo.id, { parity: { ...settings, focus: 'Export' } }, USER);
    expect(h.task(1, 'roadmap').state).toBe('cancelled');
    await h.pump();
    expect(h.task(2, 'roadmap').brief).toBe('Figma\nExport');
    h.policy('web:\n  access: false\n');
    expect(h.task(2, 'roadmap').state).toBe('cancelled');
    h.clock.advance(60 * MINUTE);
    await h.pump();
    expect(plans(h)).toHaveLength(2);
    h.policy('web:\n  access: true\n');
    await h.pump();
    h.clock.advance(10 * MINUTE);
    await h.pump();
    h.core.patchRepo(repo.id, { parity: null }, USER);
    hold.open();
    await h.settle();
    expect(h.task(3, 'roadmap').state).toBe('cancelled');
    expect(status(h)).toBeNull();
    expect(features(h)).toEqual([]);
    await h.core.stop();
  });

  it('stays idle under pause and normal spending limits, and waits on an incomplete comparison', async () => {
    const h = harness();
    const repo = await h.enable();
    h.core.setPaused(true, 'Test pause', USER);
    h.core.patchRepo(repo.id, { parity: settings }, USER);
    await h.settle();
    expect(h.tasks()).toHaveLength(0);
    h.policy('budgets:\n  dailyUsd: 0\n');
    h.core.setPaused(false, null, USER);
    await h.settle();
    expect(plans(h)).toHaveLength(0);
    expect(h.task(1, 'roadmap').stateReason).toContain('Daily budget');
    h.policy('budgets:\n  dailyUsd: 15\n');
    h.codex.script.plan = { ...report('Unsupported gap'), tools: [] };
    await h.settle();
    expect(h.task(1, 'roadmap').state).toBe('blocked');
    h.clock.advance(24 * 60 * MINUTE);
    await h.settle();
    expect(plans(h)).toHaveLength(1);
    expect(features(h)).toHaveLength(0);
    await h.core.stop();
  });

  it('backs off repeated empty scans across restarts and resets the delay when a gap is found', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'craftops-parity-'));
    const dbPath = join(dir, 'test.db');
    let h = harness({ dbPath });
    try {
      const repo = await h.enable();
      h.core.patchRepo(repo.id, { parity: settings }, USER);
      h.codex.script.plan = report();
      await h.settle();
      const before = status(h);
      expect(before).toMatchObject({ quietRounds: 1, nextAt: new Date(h.clock.now() + 10 * MINUTE).toISOString() });
      await h.core.stop();
      h = harness({ dbPath, world: h.world });
      h.codex.script.plan = [report(), report('A new gap')];
      h.clock.advance(9 * MINUTE);
      await h.settle();
      expect(status(h)).toEqual(before);
      expect(plans(h)).toHaveLength(0);
      h.clock.advance(MINUTE);
      await h.settle();
      expect(status(h)).toMatchObject({ round: 2, quietRounds: 2, nextAt: new Date(h.clock.now() + 20 * MINUTE).toISOString() });
      h.clock.advance(20 * MINUTE);
      await h.settle();
      expect(status(h)).toMatchObject({ round: 3, quietRounds: 0, nextAt: new Date(h.clock.now() + 5 * MINUTE).toISOString() });
    } finally {
      await h.core.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('bounds continuous scans per repository in a rolling day even when the target is high', async () => {
    const h = harness();
    const repo = await h.enable();
    const start = h.clock.now();
    h.core.patchRepo(repo.id, { parity: { ...settings, target: 500 } }, USER);
    h.codex.script.plan = (_, n) => report(`Workflow ${n}`);
    for (let i = 0; i < 25; i++) {
      await h.round();
      h.clock.advance(5 * MINUTE);
    }
    expect(plans(h)).toHaveLength(24);
    expect(status(h)?.nextAt).toBe(new Date(start + 24 * 60 * MINUTE).toISOString());
    h.clock.advance(24 * 60 * MINUTE - (h.clock.now() - start));
    await h.round();
    expect(plans(h)).toHaveLength(25);
    await h.core.stop();
  });
});
