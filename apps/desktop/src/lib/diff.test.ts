import { describe, expect, it } from 'vitest';
import { parseDiff } from './diff';

const PATCH = `diff --git a/src/zoom.ts b/src/zoom.ts
index 1111111..2222222 100644
--- a/src/zoom.ts
+++ b/src/zoom.ts
@@ -10,3 +10,4 @@ export function zoom() {
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 return a;
\\ No newline at end of file
diff --git a/README.md b/README.md
new file mode 100644
--- /dev/null
+++ b/README.md
@@ -0,0 +1,2 @@
+# Title
+--- not a header
`;

describe('parseDiff', () => {
  const { rows, files } = parseDiff(PATCH);

  it('lists files with their header row and counts', () => {
    expect(files.map((f) => [f.path, f.additions, f.deletions])).toEqual([
      ['src/zoom.ts', 2, 1],
      ['README.md', 2, 0],
    ]);
    for (const f of files) expect(rows[f.row]).toMatchObject({ type: 'file', path: f.path });
  });

  it('numbers old and new lines from the hunk header', () => {
    const lines = rows.filter((r) => r.type === 'add' || r.type === 'del' || r.type === 'ctx').slice(0, 5);
    expect(lines.map((r) => ('oldLine' in r ? [r.type, r.oldLine, r.newLine, r.text] : null))).toEqual([
      ['ctx', 10, 10, 'const a = 1;'],
      ['del', 11, null, 'const b = 2;'],
      ['add', null, 11, 'const b = 3;'],
      ['add', null, 12, 'const c = 4;'],
      ['ctx', 12, 13, 'return a;'],
    ]);
  });

  it('ends a hunk by line count, so an added line that looks like a header stays content', () => {
    expect(rows.at(-1)).toEqual({ type: 'add', text: '--- not a header', oldLine: null, newLine: 2 });
  });

  it('keeps notes and tolerates patches without git headers or with nothing in them', () => {
    expect(rows.some((r) => r.type === 'note' && r.text === 'No newline at end of file')).toBe(true);
    const plain = parseDiff('--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n');
    expect(plain.files).toEqual([{ path: 'x.txt', row: 0, additions: 1, deletions: 1 }]);
    expect(parseDiff('')).toEqual({ rows: [], files: [] });
  });

  it('recovers at the next file when a hunk header overstates its length', () => {
    const broken = parseDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,9 +1,9 @@\n-x\n+y\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-p\n+q\n');
    expect(broken.files.map((f) => f.path)).toEqual(['a', 'b']);
  });
});
