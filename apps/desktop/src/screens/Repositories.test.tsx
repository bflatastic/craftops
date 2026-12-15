// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createHarness, makeRepo, makeSnapshot, type Harness } from '../test/harness';
import { RepoList } from './Repositories';

let h: Harness;
afterEach(() => {
  h.dispose();
  cleanup();
});

const disabled = makeRepo({ enabled: false, autoStart: false });
async function renderRepos(repos = [disabled], demo = false) {
  const snapshot = makeSnapshot({ repos });
  snapshot.server.mode = demo ? 'demo' : 'live';
  h = createHarness(snapshot);
  const sent: unknown[] = [];
  h.routes.set('PATCH /repos/r1', (body) => {
    sent.push(body);
    return { ...repos[0], ...(body as object) };
  });
  await h.connect();
  h.render(<RepoList />, '#/repositories');
  return sent;
}

const enable = (slug = 'acme/app') => fireEvent.click(screen.getByRole('switch', { name: `Enable ${slug}` }));
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Enable repository' }));
const reference = () => screen.getByRole('textbox', { name: 'Reference app (optional)' }) as HTMLInputElement;
const change = (value: string) => fireEvent.change(reference(), { target: { value } });

it('enables a new repository and starts recurring discovery in one validated review-first request', async () => {
  const sent = await renderRepos();
  enable();
  change('X');
  confirm();
  expect((await screen.findByRole('alert')).textContent).toContain('public product name');
  expect(sent).toEqual([]);
  change('  Example Studio  ');
  confirm();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(sent).toEqual([{ enabled: true, parity: { product: 'Example Studio', target: 100, autoStart: false } }]);
});

it('keeps a blank field optional and forgets drafts on cancellation', async () => {
  const sent = await renderRepos([disabled, makeRepo({ id: 'r2', name: 'other', enabled: false })]);
  enable('acme/other');
  change('Another product');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  enable();
  expect(reference().value).toBe('');
  change('  ');
  confirm();
  await waitFor(() => expect(sent).toEqual([{ enabled: true }]));
});

it('preserves a disabled repository’s saved settings and keeps the terms out of the list', async () => {
  const sent = await renderRepos([{ ...disabled, parity: { product: 'Saved product', target: 160, autoStart: true } }]);
  expect(document.body.textContent).not.toContain('Saved product');
  expect(screen.queryByRole('link', { name: 'Compare reference app for acme/app' })).toBeNull();
  enable();
  expect(screen.getByText(/Saved reference discovery/)).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: /Reference app/ })).toBeNull();
  confirm();
  await waitFor(() => expect(sent).toEqual([{ enabled: true }]));
});

it('shows the returned settings error if an older server only enabled the repo', async () => {
  await renderRepos();
  h.routes.set('PATCH /repos/r1', () => makeRepo());
  enable();
  change('Example Studio');
  confirm();
  expect((await screen.findByRole('alert')).textContent).toContain('did not save continuous discovery');
});

it('disables reference research in demo while allowing ordinary setup', async () => {
  const sent = await renderRepos([disabled], true);
  enable();
  expect(reference().disabled).toBe(true);
  confirm();
  await waitFor(() => expect(sent).toEqual([{ enabled: true }]));
});

it('links each enabled row to its own comparison', async () => {
  await renderRepos([makeRepo({ id: 'acme/app' }), disabled]);
  expect(screen.getByRole('link', { name: 'Compare reference app for acme/app' }).getAttribute('href')).toBe('#/repositories/compare?repo=acme%2Fapp');
});
