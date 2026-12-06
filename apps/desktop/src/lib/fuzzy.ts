/**
 * Score `text` against `query` (both compared case-insensitively). Higher is better, -1 means no match.
 * A contiguous match beats a scattered one, and an earlier match beats a later one.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at !== -1) return 1000 - at;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return -1;
    gaps += found - ti;
    ti = found + 1;
  }
  return Math.max(1, 500 - gaps);
}

/** Best matches first; ties keep the input order. */
export function fuzzyFilter<T>(query: string, items: readonly T[], text: (item: T) => string, limit = 50): T[] {
  if (!query.trim()) return items.slice(0, limit);
  return items
    .map((item, index) => ({ item, index, score: fuzzyScore(query, text(item)) }))
    .filter((m) => m.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((m) => m.item);
}

/** Whether every word of `query` occurs in a text, in any order and case. An empty query matches everything. */
export function wordMatcher(query: string): (text: string) => boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return () => true;
  return (text) => {
    const haystack = text.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  };
}
