// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { createElement, useImperativeHandle, type Ref } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { FilteredList } from './FilteredList';

const native = vi.hoisted(() => ({ height: 178, scrollToOffset: vi.fn(), overflow: false }));
vi.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => native.height }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  FlatList({ ref, scrollToOverflowEnabled }: { ref: Ref<typeof native>; scrollToOverflowEnabled: boolean }) {
    native.overflow = scrollToOverflowEnabled;
    useImperativeHandle(ref, () => native, []);
    return null;
  },
}));

afterEach(() => {
  cleanup();
  native.scrollToOffset.mockClear();
  native.height = 178;
});

function results(group: string, repo?: string, query?: string, fromOverview?: boolean) {
  return createElement(FilteredList<string>, { filters: { group, repo, query, fromOverview }, data: [group], renderItem: () => null });
}

it('resets once per applied filter using the current native header, even when the list is already at the top', () => {
  const { rerender } = render(results('open'));
  expect(native.overflow).toBe(true);
  expect(native.scrollToOffset).not.toHaveBeenCalled();
  rerender(results('active'));
  expect(native.scrollToOffset).toHaveBeenCalledExactlyOnceWith({ offset: -178, animated: false });
  native.height = 96;
  rerender(results('active'));
  rerender(results('active')); // New data and unchanged selection
  expect(native.scrollToOffset).toHaveBeenCalledTimes(1);
  rerender(results('active', 'repo'));
  rerender(results('active', 'repo', 'login'));
  rerender(results('all'));
  expect(native.scrollToOffset).toHaveBeenCalledTimes(4);
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: -96, animated: false });
});

it('resets on an explicit Overview shortcut, without another jump when the route flag is cleared', () => {
  const { rerender } = render(results('active'));
  rerender(results('active', undefined, undefined, true));
  rerender(results('active'));
  expect(native.scrollToOffset).toHaveBeenCalledTimes(1);
});
