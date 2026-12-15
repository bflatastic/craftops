import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const sources = readdirSync(import.meta.dirname).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
const lines = sources.flatMap((file) =>
  readFileSync(join(import.meta.dirname, file), 'utf8')
    .split('\n')
    .map((text, index) => ({ at: `${file}:${index + 1}`, text })),
);

// `merged` and `mergeable` are read-only WorkItem fields; the bare word, a merge* call or a /merge route is not allowed.
// Raw request/graphql calls are banned too: they would sidestep the method list checked below.
// The exceptions: the body of `mergePullRequest`, which exists for the `publishing.autoMerge` rule, and the one
// mutation that takes the bot's own pull request out of draft, and the read-only thread query.
const FORBIDDEN = [
  /\bmerge\b/i,
  /\.merge\w*\s*\(/i,
  /\/merges?\b/i,
  /\bforce/i,
  /force[-_ ]?push/i,
  /updateBranchProtection/i,
  /\b(?:update|set|delete|remove|add)\w*protection/i,
  /collaborator/i,
  /\.(?:request|graphql)\s*\(/,
];

// the only calls in this package that change anything on GitHub
const ALLOWED_WRITES = ['git.deleteRef', 'issues.createComment', 'issues.updateComment', 'pulls.create', 'pulls.merge'];

it('scans the package sources', () => {
  expect(sources.sort()).toEqual(['app.ts', 'config.ts', 'index.ts', 'threads.ts', 'webhook.ts']);
});

it('allows one GitHub merge operation, pinned to the reviewed commit and preserving its history', () => {
  const start = lines.findIndex((line) => line.text.includes('async mergePullRequest('));
  const end = lines.findIndex((line, index) => index > start && line.text === '    },');
  expect(start).toBeGreaterThan(0);
  expect(end - start).toBeLessThanOrEqual(12);
  expect(lines.slice(start, end).some((line) => line.text.includes('pr.base.ref !== expectedBaseRef'))).toBe(true);
  const undraft = lines.findIndex((line) => line.text.includes('.graphql(') && line.text.includes('markPullRequestReadyForReview(input: { pullRequestId: $id })'));
  const threads = lines.findIndex((line) => line.text.trim() === 'return await gh.graphql(query, variables);');
  expect(lines.filter((line) => /\.(?:request|graphql)\s*\(/.test(line.text))).toHaveLength(2);
  expect(lines.filter((line) => /\bmutation\b/.test(line.text))).toEqual([lines[undraft]]);
  expect(lines.filter((line, index) => (index < start || index > end) && index !== undraft && index !== threads && FORBIDDEN.some((pattern) => pattern.test(line.text))).map((line) => line.at)).toEqual([]);
  const calls = lines.filter((line) => line.text.includes('.pulls.merge('));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.text).toContain("sha, merge_method: 'merge'");
});

it('writes to GitHub through REST only with the draft PR, comment and merge calls', () => {
  const methods = lines.flatMap((line) => [...line.text.matchAll(/\.rest\.(\w+\.\w+)/g)].map((match) => match[1] as string));
  // a download reads too: the log of a failed check
  const writes = [...new Set(methods.filter((method) => !/\.(?:get|list|download)|^search\./.test(method)))].sort();
  expect(methods.length).toBeGreaterThan(10);
  expect(writes).toEqual(ALLOWED_WRITES);
});
