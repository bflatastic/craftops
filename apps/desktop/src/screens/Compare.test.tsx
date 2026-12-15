// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Shell } from '../app/Shell';
import { createHarness, makeDetail, makeRun, makeSnapshot, makeTask, type Harness } from '../test/harness';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
  localStorage.clear();
});

it('keeps research separate from a local roadmap scan and opens the accepted task', async () => {
  const snapshot = makeSnapshot();
  snapshot.server.mode = 'live';
  h = createHarness(snapshot);
  const sent: unknown[] = [];
  h.routes.set('POST /repos/r1/compare', (body) => {
    sent.push(body);
    return { taskId: 'compare1', ok: true, error: null };
  });
  await h.connect();
  h.render(<Shell />, '#/repositories/compare');
  const product = await screen.findByRole('textbox', { name: 'Reference app' });
  fireEvent.change(product, { target: { value: '  Example Studio  ' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Focus (optional)' }), { target: { value: 'Vector export' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start comparison' }));
  await waitFor(() => expect(sent).toEqual([{ product: 'Example Studio', focus: 'Vector export' }]));
  await waitFor(() => expect(location.hash).toBe('#/tasks/compare1?view=tree&kind=roadmap&done=1'));
});

it('saves continuous research with review-first defaults and rejects invalid targets', async () => {
  const snapshot = makeSnapshot();
  snapshot.server.mode = 'live';
  h = createHarness(snapshot);
  const sent: unknown[] = [];
  h.routes.set('PATCH /repos/r1', (body) => {
    sent.push(body);
    return { ...snapshot.repos[0], ...(body as object) };
  });
  await h.connect();
  h.render(<Shell />, '#/repositories/compare');
  fireEvent.change(await screen.findByRole('textbox', { name: 'Reference app' }), { target: { value: ' Figma ' } });
  fireEvent.click(screen.getByRole('switch', { name: 'Keep finding gaps' }));
  const target = screen.getByLabelText('Open gap target');
  fireEvent.change(target, { target: { value: '501' } });
  const submit = () => screen.getByRole('button', { name: /^Start continuous discovery/ });
  expect(submit().getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(submit());
  expect(sent).toEqual([]);
  fireEvent.change(target, { target: { value: '150' } });
  fireEvent.click(submit());
  await waitFor(() => expect(sent).toEqual([{ parity: { product: 'Figma', focus: '', target: 150, autoStart: false } }]));
});

it('shows the active research run instead of a previous fetch error during retries', async () => {
  const scan = makeTask({ id: 'retry', kind: 'roadmap', state: 'discovered', brief: 'Example Studio\nOverview', stateReason: 'Git fetch failed' });
  const snapshot = makeSnapshot({ tasks: [scan], runs: [makeRun({ taskId: scan.id, role: 'plan', stage: scan.state })] });
  snapshot.repos[0]!.parity = { product: 'Example Studio', target: 100, autoStart: false };
  h = createHarness(snapshot);
  await h.connect();
  h.render(<Shell />, '#/repositories/compare');
  expect(await screen.findByText('Scan in progress')).toBeTruthy();
  expect(screen.getByText('Researching')).toBeTruthy();
  expect(screen.queryByText(/Git fetch failed/)).toBeNull();
});

it('counts only open gaps for the saved product and can stop without changing any feature', async () => {
  const snapshot = makeSnapshot({ tasks: [
    makeTask({ id: 'gap1', kind: 'feature', state: 'discovered', brief: 'Add styles.\n\nReference: Figma · Colors\n\nSource: https://example.com/a' }),
    makeTask({ id: 'gap2', kind: 'feature', state: 'closed', brief: 'Old.\n\nReference: Figma' }),
    makeTask({ id: 'gap3', kind: 'feature', state: 'discovered', brief: 'Mixer.\n\nReference: FL Studio' }),
  ] });
  snapshot.server.mode = 'live';
  snapshot.repos[0]!.parity = { product: 'Figma', target: 100, autoStart: false };
  h = createHarness(snapshot);
  const sent: unknown[] = [];
  h.routes.set('PATCH /repos/r1', (body) => { sent.push(body); return { ...snapshot.repos[0], parity: null }; });
  await h.connect();
  h.render(<Shell />, '#/repositories/compare');
  expect(await screen.findByText('1 / 100 open gaps')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Stop discovery' }));
  await waitFor(() => expect(sent).toEqual([{ parity: null }]));
});

it('exposes proposed work and prepares an editable roadmap change without starting it', async () => {
  const report = makeTask({ id: 'research', title: 'Compare with Example Studio', kind: 'roadmap', brief: 'Example Studio\nVector export', plan: 'Include export options. Verify the generated file.', state: 'closed' });
  const feature = makeTask({ id: 'f1', title: 'Add SVG export', kind: 'feature', state: 'discovered' });
  const snapshot = makeSnapshot({ tasks: [report, feature], runs: [] });
  h = createHarness(snapshot);
  h.routes.set('GET /tasks/research', () => ({ ...makeDetail(report), timeline: [{ ...snapshot.recentEvents[0]!, taskId: report.id, type: 'roadmap.compared', data: { featureIds: [feature.id] } }] }));
  await h.connect();
  h.render(<Shell />, '#/tasks/research?view=tree&kind=roadmap&done=1');
  expect(await screen.findByRole('link', { name: /Add SVG export/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: 'Draft roadmap update' }));
  expect(await screen.findByDisplayValue('Update roadmap for Example Studio')).toBeTruthy();
  expect((screen.getByRole('textbox', { name: 'Instructions' }) as HTMLTextAreaElement).value).toContain(report.plan);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('link', { name: 'Draft roadmap update' })).toBeTruthy();
});
