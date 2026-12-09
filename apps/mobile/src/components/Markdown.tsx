import { issueLinks, parseMarkdown, type Block, type Inline } from '@craftops/contracts';
import { fontWeight, radius, space, type ThemeColors } from '@craftops/design-tokens';
import { memo, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { T } from './ui';
import { openExternal } from '@/lib/perform';
import { type, useColors } from '@/lib/theme';

/* What an agent wrote, drawn as native text. Only what the reader knows becomes an element; the rest stays text. */

function inline(nodes: Inline[], c: ThemeColors, key = ''): ReactNode[] {
  return nodes.map((node, i): ReactNode => {
    const k = `${key}${i}`;
    if (typeof node === 'string') return node;
    switch (node.t) {
      case 'code':
        return (
          <Text key={k} style={[type.mono, { backgroundColor: c.surfaceActive }]}>
            {node.text}
          </Text>
        );
      case 'bold':
        return (
          <Text key={k} style={styles.bold}>
            {inline(node.children, c, k)}
          </Text>
        );
      case 'italic':
        return (
          <Text key={k} style={styles.italic}>
            {inline(node.children, c, k)}
          </Text>
        );
      case 'link':
        return (
          <Text key={k} accessibilityRole="link" style={{ color: c.accentText }} onPress={() => openExternal(node.href)}>
            {inline(node.children, c, k)}
          </Text>
        );
    }
  });
}

function BlockView({ block, c }: { block: Block; c: ThemeColors }) {
  switch (block.t) {
    case 'p':
      return <T selectable>{inline(block.inline, c)}</T>;
    case 'h':
      return (
        <T accessibilityRole="header" weight="semibold" variant={block.level <= 2 ? 'title' : 'body'}>
          {inline(block.inline, c)}
        </T>
      );
    case 'code':
      return (
        <ScrollView horizontal style={[styles.code, { backgroundColor: c.surfaceRaised }]} contentContainerStyle={styles.codeBody}>
          <T variant="mono" selectable>
            {block.text}
          </T>
        </ScrollView>
      );
    case 'list':
      return (
        <View style={styles.list}>
          {block.items.map((item, i) => (
            <View key={i} style={[styles.item, { paddingLeft: item.depth * space[6] }]}>
              <T color="textMuted" style={styles.marker}>
                {/\d/.test(item.marker) ? item.marker : '•'}
              </T>
              <T selectable style={styles.fill}>
                {inline(item.inline, c)}
              </T>
            </View>
          ))}
        </View>
      );
    case 'table':
      // a phone is too narrow for columns: each row reads as one line
      return (
        <View style={styles.list}>
          {[block.head, ...block.rows].map((row, i) => (
            <T key={i} variant="secondary" weight={i === 0 ? 'semibold' : undefined} selectable>
              {row.map((cell, j) => (
                <Text key={j}>
                  {j > 0 ? <Text style={{ color: c.textFaint }}>{'  ·  '}</Text> : null}
                  {inline(cell, c, `${j}`)}
                </Text>
              ))}
            </T>
          ))}
        </View>
      );
    case 'quote':
      return (
        <View style={[styles.quote, { borderLeftColor: c.borderStrong }]}>
          <T color="textMuted" selectable>
            {inline(block.inline, c)}
          </T>
        </View>
      );
    case 'hr':
      return <View style={[styles.rule, { backgroundColor: c.border }]} />;
  }
}

/** Memoized: a chat draws again on every update, and a message's text never changes. `repo` (`owner/name`) turns `#123` into a link to it. */
export const Markdown = memo(function Markdown({ children, repo }: { children: string; repo?: string }) {
  const c = useColors();
  return (
    <View style={styles.blocks}>
      {parseMarkdown(children, issueLinks(repo)).map((block, i) => (
        <BlockView key={i} block={block} c={c} />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  blocks: { gap: space[4] },
  bold: { fontWeight: fontWeight.semibold },
  italic: { fontStyle: 'italic' },
  code: { borderRadius: radius.md },
  codeBody: { paddingHorizontal: space[5], paddingVertical: space[4] },
  list: { gap: space[2] },
  item: { flexDirection: 'row', gap: space[3] },
  marker: { minWidth: space[6] },
  quote: { borderLeftWidth: 3, paddingLeft: space[4] },
  rule: { height: StyleSheet.hairlineWidth },
});
