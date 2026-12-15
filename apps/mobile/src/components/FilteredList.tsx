import { useHeaderHeight } from 'expo-router/react-navigation';
import { useLayoutEffect, useRef } from 'react';
import { FlatList, Platform, type FlatListProps } from 'react-native';

interface Filters {
  group?: string;
  repo?: string;
  query?: string;
  fromOverview?: boolean;
}

const STICKY_HEADER = [0];
const ios = Platform.OS === 'ios';

/** Keep the list and its horizontal filters mounted while results change. */
export function FilteredList<Item>({ filters, ...props }: FlatListProps<Item> & { filters: Filters }) {
  const list = useRef<FlatList<Item>>(null);
  const headerHeight = useHeaderHeight();
  const previous = useRef(filters);
  const { group, repo, query, fromOverview } = filters;

  // Move once, after applying a filter. Live updates, title collapse and back navigation keep the reading position.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { group, repo, query, fromOverview };
    if (before.group === group && before.repo === repo && before.query === query && !(fromOverview && !before.fromOverview)) return;

    // UIKit's automatic inset includes the navigation bar. Fabric clamps negative offsets without overflow enabled.
    list.current?.scrollToOffset({ offset: ios ? -headerHeight : 0, animated: false });
  }, [group, repo, query, fromOverview, headerHeight]);

  return (
    <FlatList
      {...props}
      ref={list}
      stickyHeaderIndices={STICKY_HEADER}
      contentInsetAdjustmentBehavior="automatic"
      scrollToOverflowEnabled={ios}
    />
  );
}
