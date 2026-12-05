// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../test/harness';
import { Select } from './overlays';

afterEach(cleanup);

const OPTIONS = [
  { value: '', label: 'All' },
  { value: 'r1', label: 'acme/app' },
  { value: 'r2', label: 'acme/figcraft' },
  { value: 'r3', label: 'octo/site' },
];

it('a searchable select filters its options by what is typed and reports the picked value', async () => {
  const onChange = vi.fn();
  render(<Select inline searchable label="Repo" value="" onChange={onChange} options={OPTIONS} />);
  const trigger = screen.getByRole('combobox', { name: 'Repo' });
  expect(trigger.textContent).toContain('All');

  fireEvent.click(trigger);
  const search = await screen.findByRole('combobox', { name: 'Search Repo' });
  expect(screen.getAllByRole('option')).toHaveLength(4);

  fireEvent.change(search, { target: { value: 'fig' } });
  await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['acme/figcraft']));

  fireEvent.click(screen.getByRole('option', { name: 'acme/figcraft' }));
  expect(onChange).toHaveBeenCalledWith('r2');
});
