/** Unified diff → flat rows ready for a virtualized viewer. */
export type DiffRow =
  | { type: 'file'; path: string; fileIndex: number }
  | { type: 'hunk'; text: string }
  | { type: 'add' | 'del' | 'ctx'; text: string; oldLine: number | null; newLine: number | null }
  /** binary notice, mode change, "\ No newline at end of file" */
  | { type: 'note'; text: string };

export interface ParsedDiff {
  rows: DiffRow[];
  /** row index of each file header, in patch order */
  files: Array<{ path: string; row: number; additions: number; deletions: number }>;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const stripPrefix = (p: string) => p.replace(/^[ab]\//, '');

export function parseDiff(patch: string): ParsedDiff {
  const rows: DiffRow[] = [];
  const files: ParsedDiff['files'] = [];
  let oldLine = 0;
  let newLine = 0;
  // lines the current hunk still owes; a hunk ends by count, so a removed line reading "-- x" is never taken for a header
  let oldLeft = 0;
  let newLeft = 0;
  let fileHasHunk = false;
  const file = () => files[files.length - 1];
  const startFile = (path: string) => {
    files.push({ path, row: rows.length, additions: 0, deletions: 0 });
    rows.push({ type: 'file', path, fileIndex: files.length - 1 });
    fileHasHunk = false;
  };

  for (const line of patch.split('\n')) {
    // hunk content always starts with a space, +, - or a backslash, so a git header ends any hunk, even a miscounted one
    if (line.startsWith('diff --git ')) oldLeft = newLeft = 0;
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (line.startsWith('diff --git ')) {
      // "diff --git a/x b/x": the b-side path, corrected below by +++ / rename lines when present
      startFile(stripPrefix(line.slice(line.lastIndexOf(' b/') + 1)));
    } else if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      const path = line.slice(4).split('\t')[0]!;
      // a patch without "diff --git" headers starts a file at its --- line
      if (line.startsWith('--- ') && (!file() || fileHasHunk)) startFile(stripPrefix(path));
      else if (line.startsWith('+++ ') && path !== '/dev/null' && file()) {
        file()!.path = stripPrefix(path);
        const header = rows[file()!.row] as Extract<DiffRow, { type: 'file' }>;
        header.path = file()!.path;
      }
    } else if (!inHunk && line.startsWith('@@')) {
      const m = HUNK.exec(line);
      if (!m) continue;
      if (!file()) startFile('(unknown file)');
      oldLine = Number(m[1]);
      newLine = Number(m[3]);
      oldLeft = Number(m[2] ?? 1);
      newLeft = Number(m[4] ?? 1);
      fileHasHunk = true;
      rows.push({ type: 'hunk', text: line });
    } else if (inHunk && line.startsWith('+')) {
      rows.push({ type: 'add', text: line.slice(1), oldLine: null, newLine: newLine++ });
      newLeft--;
      file()!.additions++;
    } else if (inHunk && line.startsWith('-')) {
      rows.push({ type: 'del', text: line.slice(1), oldLine: oldLine++, newLine: null });
      oldLeft--;
      file()!.deletions++;
    } else if (inHunk && (line.startsWith(' ') || line === '')) {
      // some tools strip the single space of an empty context line
      rows.push({ type: 'ctx', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
      oldLeft--;
      newLeft--;
    } else if (line.startsWith('\\') || line.startsWith('Binary files ') || line.startsWith('rename ') || line.startsWith('new file mode') || line.startsWith('deleted file mode')) {
      if (file()) rows.push({ type: 'note', text: line.replace(/^\\ /, '') });
    }
    // index lines, mode lines and the trailing empty line carry nothing the reader needs
  }
  return { rows, files };
}
