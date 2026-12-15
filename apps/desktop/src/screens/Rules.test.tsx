// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_POLICY } from '@craftops/contracts';
import { createHarness } from '../test/harness';
import { Rules } from './Rules';

afterEach(cleanup);

it('offers Astra 6.3 for planning and updates only the draft when selected', async () => {
  const h = createHarness();
  try {
    await h.connect();
    h.render(<Rules />, '#/rules');
    const picker = await screen.findByRole('combobox', { name: 'Plan · Model' });
    expect(picker.textContent).toContain(DEFAULT_POLICY.models.plan.model);
    fireEvent.click(picker);
    const astra = await screen.findByRole('option', { name: 'gpt-6.3-astra' });
    fireEvent.pointerDown(astra);
    fireEvent.click(astra);
    expect(picker.textContent).toContain('gpt-6.3-astra');
    fireEvent.click(screen.getByRole('tab', { name: 'YAML' }));
    const draft = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Global policy (YAML)' });
    expect(draft.value).toContain('model: gpt-6.3-astra');
  } finally {
    h.dispose();
  }
});
