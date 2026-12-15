import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApprovedResolutions, BaseMerge } from '@craftops/contracts';

const MAX_SIZE = 512 * 1024;
const plain = (s: string) => !/[\0\ufffd]/.test(s);
const markers = /^(?:<{7}|>{7}|\|{7}|={7})/m;
const sharedDoc = /(?:^|\/)[\w.-]*(?:parity|roadmap|changelog)[\w.-]*\.md$/i;

// Markdown table rows and keyed bullets have an identity independent of their position.
function record(line: string) {
  const row = /^\|\s*([^|]+?)\s*\|.+\|$/.exec(line);
  const bullet = /^[-*] (?:\[[ xX]\] )?([#\w.-]+):\s+\S/.exec(line);
  const key = (row ?? bullet)?.[1]?.replace(/[*_`\s]/g, '').toLowerCase();
  if (!key || !/[a-z0-9]/.test(key)) return null;
  return { key, format: row ? 'table' + line.split('|').length : 'bullet' };
}

/** Adjacent lines conflict in Git even when the two changes are to distinct records.
 * For existing rows, keep their order and apply only unambiguous three-way decisions. */
function combineBlock(base: string[], ours: string[], theirs: string[], touched: Set<string>) {
  let format: string | undefined;
  function keyed(lines: string[]) {
    const records = new Map<string, string>();
    for (const line of lines) {
      const entry = record(line);
      if (!entry || (format && entry.format !== format) || records.has(entry.key) || touched.has(entry.key)) return null;
      format = entry.format;
      records.set(entry.key, line);
    }
    return records;
  }
  if (!base.length) {
    const additions = keyed([...theirs, ...ours]);
    if (!additions) return null;
    for (const key of additions.keys()) touched.add(key);
    return [...additions.values()];
  }
  const original = keyed(base), left = keyed(ours), right = keyed(theirs);
  if (!original || !left || !right) return null;
  const order = new Map([...original.keys()].map((key, index) => [key, index]));
  for (const side of [left, right]) {
    let last = -1;
    for (const key of side.keys()) {
      const index = order.get(key);
      if (index === undefined || index <= last) return null;
      last = index;
    }
  }
  const result: string[] = [];
  for (const [key, before] of original) {
    touched.add(key);
    const a = left.get(key), b = right.get(key);
    if (a !== b && a !== before && b !== before) return null;
    // A deletion is preserved only when the other branch left this exact row alone or also removed it.
    const value = a === before ? b : a;
    if (value !== undefined) result.push(value);
  }
  return result;
}

export function combineRecords(text: string): string | null {
  if (!plain(text) || /^ *(?:```|~~~)/m.test(text)) return null;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const output: string[] = [];
  const existing = new Set<string>();
  const touched = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith('<<<<<<< ')) {
      if (markers.test(line)) return null;
      const entry = record(line);
      if (entry) existing.add(entry.key);
      output.push(line);
      continue;
    }
    const ours: string[] = [], base: string[] = [], theirs: string[] = [];
    while (++i < lines.length && !markers.test(lines[i]!)) ours.push(lines[i]!);
    if (!lines[i]?.startsWith('||||||| ')) return null;
    while (++i < lines.length && !markers.test(lines[i]!)) base.push(lines[i]!);
    if (lines[i] !== '=======') return null;
    while (++i < lines.length && !markers.test(lines[i]!)) theirs.push(lines[i]!);
    if (!lines[i]?.startsWith('>>>>>>> ') || !ours.length || !theirs.length) return null;
    const combined = combineBlock(base, ours, theirs, touched);
    if (!combined) return null;
    output.push(...combined);
  }
  if (!touched.size || [...touched].some((key) => existing.has(key))) return null;
  return output.join(eol);
}

type Git = (args: string[]) => Promise<string>;

async function approvedText(git: Git, commit: string, path: string, mode: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return null;
  const file = await git(['--literal-pathspecs', 'ls-tree', '-lz', commit, '--', path]);
  const blob = /^(\d+) blob ([a-f0-9]+) +(\d+)\t([^\0]+)\0$/.exec(file);
  if (!blob || blob[1] !== mode || blob[4] !== path || Number(blob[3]) > MAX_SIZE) return null;
  const text = await git(['cat-file', 'blob', blob[2]!]);
  return plain(text) && !markers.test(text) && Buffer.byteLength(text) === Number(blob[3]) ? text : null;
}

/** Only called from a fresh merge in a managed first-party worktree. Never write
 * through a checkout link, replace an edited file or learn a partial resolution. */
export async function assistMerge(root: string, git: Git, paths: string[], approved: ApprovedResolutions): Promise<NonNullable<BaseMerge['assistance']>> {
  const result: NonNullable<BaseMerge['assistance']> = { combined: [], reused: [], fingerprints: [] };
  const entries = new Map<string, string[]>();
  for (const row of (await git(['ls-files', '--unmerged', '-z'])).split('\0')) {
    const match = /^(100(?:644|755)) ([a-f0-9]+) ([123])\t([\w./ -]+)$/.exec(row);
    if (!match) continue;
    const path = match[4]!;
    const stages = entries.get(path) ?? [];
    stages[Number(match[3]) - 1] = match[1] + ':' + match[2];
    entries.set(path, stages);
  }
  const dir = await realpath(root);
  for (const path of paths.slice(0, 64)) {
    const stages = entries.get(path);
    if (!stages?.[0] || !stages[1] || !stages[2] || path.split('/').some((part) => !part || /^[. ]+$|[. ]$|^\.git$/i.test(part))) continue;
    const mode = stages[0].slice(0, 6);
    if (!stages.every((stage) => stage.startsWith(mode))) continue;
    const file = join(dir, path);
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_SIZE || await realpath(file) !== file) continue;
    const original = await readFile(file, 'utf8');
    if (!plain(original) || !/^<<<<<<< /m.test(original) || !/^\|{7} /m.test(original)) continue;
    const key = createHash('sha256').update(JSON.stringify([path, stages])).digest('hex');
    result.fingerprints.push(key);
    const commit = approved[key];
    const previous = commit ? await approvedText(git, commit, path, mode).catch(() => null) : null;
    const resolved = previous ?? (sharedDoc.test(path) ? combineRecords(original) : null);
    if (resolved === null || Buffer.byteLength(resolved) > MAX_SIZE) continue;
    const tmp = file + '.craftops-' + randomUUID();
    await writeFile(tmp, resolved, { flag: 'wx', mode: stat.mode });
    try {
      if (await readFile(file, 'utf8') !== original) continue;
      await rename(tmp, file);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    (previous === null ? result.combined : result.reused).push(path);
  }
  const fixed = [...result.combined, ...result.reused];
  if (fixed.length) await git(['--literal-pathspecs', 'add', '--', ...fixed]);
  return result;
}
