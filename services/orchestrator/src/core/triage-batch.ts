import { canTransition, type DiscussionEntry, type Task, type WorkItem } from '@craftops/contracts';
import { MAX_BLOCK, type OperatorMessage } from './prompts';

type Title = Pick<Task, 'number' | 'title'>;
type Tracked = Pick<Task, 'repoId' | 'kind' | 'state' | keyof Title>;
type Subject = Tracked & Pick<Task, 'attempts' | 'closesIssue'>;
type Item = Pick<WorkItem, 'kind' | 'number' | 'title' | 'body' | 'labels'>;

const FULL_LIST = 48;
const SHORTLIST = 32;
const RECENT = 6;
const ATTACHMENT = /!\[|<(?:img|video)\b|github\.com\/(?:user-attachments|[^/\s]+\/[^/\s]+\/assets)\/|user-images\.githubusercontent\.com\//i;
const SENSITIVE = /\b(?:security|vulnerabilit\w*|credentials?|passwords?|secrets?|(?:private|api)[ _-]?keys?|permissions?|auth\w*|tokens?|deploy\w*|billing|payments?)\b/i;
const words = (text: string) => new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu));

/** Index only the title data triage already sees. Bodies, conversations and decisions stay per run. */
function buildIndex(open: readonly Title[]) {
  const postings = new Map<string, number[]>();
  const titles = open.map(({ number, title }, i) => {
    for (const word of words(title)) {
      const matches = postings.get(word);
      if (matches) matches.push(i);
      else postings.set(word, [i]);
    }
    return Object.freeze({ number, title });
  });
  return { titles, postings };
}

/** One index per active repository and numbering scheme. Compare snapshots by value because
 * SQLite returns fresh rows and a new issue, rename or closure must be reflected immediately. */
export function createTriageBatch() {
  const cache = new Map<string, ReturnType<typeof buildIndex>>();
  return (task: Subject, item: Item, tracked: readonly Tracked[], operator: readonly OperatorMessage[], comments: readonly DiscussionEntry[]): Title[] => {
    const open = tracked.filter((t) => t.repoId === task.repoId && t.kind === task.kind && canTransition(t.state, 'cancelled'));
    const all = () => open.filter((t) => t.number !== task.number).map(({ number, title }) => ({ number, title }));
    if (open.length <= FULL_LIST + 1 || task.state !== 'discovered' || task.attempts || task.closesIssue !== null) return all();
    if (operator.length || comments.length || item.kind !== task.kind || item.number !== task.number || item.body.length > MAX_BLOCK) return all();
    const roadmap = task.kind === 'feature' && /\n\n(?:Reference|Source): /.test(item.body);
    if (task.kind !== 'issue' && !roadmap) return all();

    const text = [item.title, ...item.labels, item.body].join('\n');
    const titleWords = words(item.title);
    if (titleWords.size < 2 || ATTACHMENT.test(text) || SENSITIVE.test(text)) return all();
    const key = task.repoId + '/' + task.kind;
    let index = cache.get(key);
    if (!index || index.titles.length !== open.length || index.titles.some((t, i) => t.number !== open[i]!.number || t.title !== open[i]!.title)) {
      if (!index && cache.size >= 16) cache.delete(cache.keys().next().value!);
      index = buildIndex(open);
      cache.set(key, index);
    }

    const { titles, postings } = index;
    const mentions = new Set((text.match(/\b\d+\b/g) ?? []).map(Number));
    const scores = new Float64Array(titles.length);
    // A distinctive term in the title carries more weight than a common word in the description.
    for (const word of words(text)) {
      const matches = postings.get(word);
      if (!matches) continue;
      const weight = Math.log1p(titles.length / matches.length) * (titleWords.has(word) ? 4 : 1);
      for (const i of matches) scores[i] = scores[i]! + weight;
    }
    const candidates = titles.map((t, i) => ({ t, score: scores[i]! })).filter(({ t }) => t.number !== task.number);
    if (!candidates.some(({ score }) => score > 0)) return all();
    // Reserve space for nearby work even when its vocabulary differs. References and exact
    // duplicate titles always come first, even if they alone exceed the normal shortlist.
    const reverse = new RegExp('#' + task.number + '\\b');
    const selected = new Set<Title>();
    for (const { t } of candidates) {
      if (mentions.has(t.number) || reverse.test(t.title) || t.title === item.title) selected.add(t);
    }
    for (const { t } of candidates.slice(-RECENT)) selected.add(t);
    for (const { t } of candidates.sort((a, b) => b.score - a.score)) {
      if (selected.size >= SHORTLIST) break;
      selected.add(t);
    }
    return [...selected];
  };
}
