// @vitest-environment jsdom
import { TASK_STATES } from '@craftops/contracts';
import { STATE_META } from '@craftops/design-tokens';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusBadge } from './base';

afterEach(cleanup);

describe('StatusBadge', () => {
  it.each(TASK_STATES)('renders an icon and the label for %s', (state) => {
    const { container, getByText } = render(<StatusBadge state={state} />);
    // status is never color alone: a decorative icon plus the text label
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(getByText(STATE_META[state].label)).toBeTruthy();
  });

  it('uses a distinct label for every state', () => {
    expect(new Set(TASK_STATES.map((s) => STATE_META[s].label)).size).toBe(TASK_STATES.length);
  });
});
