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
// GraphQL call that takes the bot's own pull request out of draft.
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
  expect(sources.sort()).toEqual(['app.ts', 'config.ts', 'index.ts', 'webhook.ts']);
});

it('uses no forbidden GitHub API outside the one merge operation, which pins the commit it merges', () => {
  const start = lines.findIndex((line) => line.text.includes('async mergePullRequest('));
  const end = lines.findIndex((line, index) => index > start && line.text === '    },');
  expect(start).toBeGreaterThan(0);
  expect(end - start).toBeLessThan(12);
  const undraft = lines.findIndex((line) => line.text.includes('.graphql(') && line.text.includes('markPullRequestReadyForReview(input: { pullRequestId: $id })'));
  expect(lines.filter((line) => /\.(?:request|graphql)\s*\(/.test(line.text))).toHaveLength(1);
  expect(lines.filter((line, index) => (index < start || index > end) && index !== undraft && FORBIDDEN.some((pattern) => pattern.test(line.text))).map((line) => line.at)).toEqual([]);
  // GitHub refuses the merge when the head is no longer the commit that was reviewed
  expect(lines.filter((line) => line.text.includes('.pulls.merge(')).map((line) => line.text.includes('sha,'))).toEqual([true]);
});

it('writes to GitHub through REST only with the draft PR, comment and merge calls', () => {
  const methods = lines.flatMap((line) => [...line.text.matchAll(/\.rest\.(\w+\.\w+)/g)].map((match) => match[1] as string));
  // a download reads too: the log of a failed check
  const writes = [...new Set(methods.filter((method) => !/\.(?:get|list|download)|^search\./.test(method)))].sort();
  expect(methods.length).toBeGreaterThan(10);
  expect(writes).toEqual(ALLOWED_WRITES);
});
