// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { TitleBar } from './TitleBar';

afterEach(cleanup);

it('outside the desktop shell it names the app, offers the drag region and draws no window buttons', () => {
  const { container, getByText } = render(<TitleBar />);
  expect(getByText('CraftOps')).toBeTruthy();
  expect(container.querySelector('[data-tauri-drag-region]')).not.toBeNull();
  // minimize, maximize and close only exist where there is a native window to act on
  expect(container.querySelector('button')).toBeNull();
});
