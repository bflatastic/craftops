import type { PlanOutput } from '@craftops/contracts';

/** Compare the work named, ignoring common PR and milestone decorations.
 * Preserve word order, numbers, platform and format names: these can define distinct gaps. */
export const gapKey = (title: string) => title.normalize('NFKC').trim().toLowerCase()
  .replace(/^(?:feat(?:ure)?(?:\([^)]{1,50}\))?|m\d+|phase \d+)\s*:\s*/, '')
  .replace(/\s*\(#\d+\)$/, '')
  .replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim()
  .replace(/^(?:add|implement|support|enable) (?=\S+ \S+)/, '');

// Citations are displayed as text. They never become a task URL or a server-side fetch.
function citation(value: string): string | null {
  const text = value.trim();
  if (text.length > 512 || !/^https:\/\/[^\s\\]+$/i.test(text) || !URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.username || url.password || url.port || !/\.[a-z]{2,}$/i.test(url.hostname) || /\.(?:local|localhost|internal|lan|home\.arpa)$/i.test(url.hostname)) return null;
  // A fragment or tracking parameter doesn't make a second source.
  url.hash = '';
  url.search = '';
  return url.href;
}

/** Verify observable research activity and citation membership. Source accuracy still needs review. */
export function compareEvidence(output: PlanOutput, searches: number) {
  const documents = new Set(output.documents.map(citation).filter((url): url is string => !!url).slice(0, 40));
  const features = output.features.flatMap((feature) => {
    const source = citation(feature.source);
    if (!source || !documents.has(source) || !feature.title.trim() || !feature.brief.trim()) return [];
    return [{ ...feature, source, issue: null, milestone: null }];
  });
  const error = searches < 2 || documents.size < 2
    ? 'Comparison incomplete. Two distinct web searches and two public source pages are required. Check web access or narrow the focus, then retry.'
    : output.features.length && !features.length
      ? 'No proposed gap cited a usable source from the comparison. Retry with a narrower focus.'
      : null;
  return { error, documents: [...documents], features, excluded: output.features.length - features.length };
}

export function comparisonReport(summary: string, documents: string[], searches: number, excluded: number, sha: string, date: string, gaps: { title: string; source: string }[]) {
  return [
    `Compared ${date.slice(0, 10)} at ${sha.slice(0, 8)} · ${searches} searches · ${documents.length} sources`,
    summary.trim().slice(0, 3000),
    gaps.length ? ['Proposed roadmap additions', ...gaps.map((gap) => `• ${gap.title} [${documents.indexOf(gap.source) + 1}]`)].join('\n') : 'No new gaps were added in this comparison. Unchecked behavior may still differ.',
    excluded ? `${excluded} suggestions lacked usable evidence and were excluded.` : '',
    ['Sources reported by the agent · verify before implementation', ...documents.map((url, i) => `[${i + 1}] ${url}`)].join('\n'),
  ].filter(Boolean).join('\n\n');
}
