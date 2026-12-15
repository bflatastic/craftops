import { posix, win32 } from 'node:path';

export interface ToolDecision {
  allow: boolean;
  reason?: string;
}

const ALLOW: ToolDecision = { allow: true };
const deny = (reason: string): ToolDecision => ({ allow: false, reason });

export const READING_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob']);
const FILE_TOOLS = new Set([...READING_TOOLS, 'Edit', 'Write', 'NotebookEdit']);
/** the list of steps an agent keeps for itself */
export const TASK_LIST_TOOLS = ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'];
/** input fields of the file tools that name a path or a path pattern */
const PATH_FIELDS = ['file_path', 'path', 'glob', 'notebook_path'];
/** a host on this computer or its network (private, link-local, carrier-grade and Tailscale ranges, every IPv6 literal, names without a dot) */
const LOCAL_HOST = /^([^.]+|.*\.(localhost|local|internal|lan|home\.arpa)|\[.*\]|(0|127|10|192\.168|169\.254|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))(\.\d+){2,3})$/i;

// shortcut: a public name that resolves to a private address gets past this, resolve the name here when agents must be kept off the local network for certain
function checkAddress(url: unknown): ToolDecision {
  const parsed = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return deny('WebFetch needs a whole http or https address, without a sign-in in it.');
  // the page is fetched from this computer, so a local address would reach the service itself and whatever else listens nearby
  return LOCAL_HOST.test(parsed.hostname) ? deny('WebFetch opens public web pages only, not addresses on this computer or its network.') : ALLOW;
}

const DENIED_PROGRAMS = new Set(['gh', 'curl', 'wget', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'netcat', 'telnet', 'sudo', 'doas', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
/** publishing, credentials and configuration, every subcommand that talks to a remote, and the ones that create a repository */
const DENIED_GIT = /^(push|send-pack|remote|config|credential(-.+)?|fetch|pull|clone|ls-remote|submodule|init|worktree)$/;
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const PUBLISHERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'poetry', 'twine', 'gem', 'docker', 'podman', 'nuget', 'dotnet']);
const PUBLISH_VERBS = new Set(['publish', 'push', 'upload']);
const DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin']);
const HOME_REFERENCE = /(^|[\s=:'"<>(])~|\$\{?(HOME|USERPROFILE)\b|%USERPROFILE%/i;

/** A path with a `.git` component at any depth, in any spelling a filesystem resolves to it (case, NTFS short name, trailing dots, stream suffix). */
const DOT_GIT = /(^|[\\/])(\.git|git~1)[. ]*(:[^\\/]*)?([\\/]|$)/i;
const DOT_GIT_DENIED = 'The ".git" entries of the workspace belong to the service: they may not be created, changed or removed.';

const isWindowsPath = (p: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(p);

/** True when `target`, resolved against `cwd`, lies outside it. The path flavour (POSIX or Windows) follows `cwd`, not the host. */
export function escapes(cwd: string, target: string): boolean {
  if (!isWindowsPath(cwd)) {
    if (isWindowsPath(target)) return true;
    const rel = posix.relative(cwd, posix.resolve(cwd, target));
    return rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel);
  }
  // Git Bash spells C:\work as /c/work
  const rel = win32.relative(cwd, win32.resolve(cwd, target.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:')));
  return rel === '..' || rel.startsWith('..\\') || win32.isAbsolute(rel);
}

const programName = (word: string) => word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');

function gitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // -c and --config-env set configuration (aliases, ssh command, credential helper) for one invocation
    if (/^(-c|--config-env)/.test(arg)) return 'config';
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) i++;
    else if (!arg.startsWith('-')) return arg.toLowerCase();
  }
  return null;
}

// shortcut: a deny list over shell text is a guard rail, not a sandbox (an interpreter one-liner gets past it), use an OS sandbox or container when untrusted code must be contained
function checkCommand(command: string, cwd: string): ToolDecision {
  if (HOME_REFERENCE.test(command)) return deny('Commands may not reference the home directory; work inside the workspace.');
  for (const segment of command.split(/[;&|\r\n]+/)) {
    const words = segment.split(/[\s<>()`{},]+/).map((w) => w.replace(/['"]/g, '')).filter(Boolean);
    for (const [i, word] of words.entries()) {
      const name = programName(word);
      const rest = words.slice(i + 1);
      if (DENIED_PROGRAMS.has(name)) return deny(`"${name}" is not available: no network access, remote shells or privilege escalation.`);
      if (name === 'git') {
        const sub = gitSubcommand(rest);
        if (sub && DENIED_GIT.test(sub)) return deny(`"git ${sub}" is not available: the service fetches, configures and publishes; the agent only edits the workspace.`);
      }
      if (PUBLISHERS.has(name) && rest.some((w) => PUBLISH_VERBS.has(w.toLowerCase()))) return deny(`"${name}" may not publish or push anything.`);
      const candidates = [word, word.slice(word.indexOf('=') + 1)];
      // shell text does not say whether a word is read or written, so any mention is refused
      if (candidates.some((c) => DOT_GIT.test(c))) return deny(DOT_GIT_DENIED);
      // the first word is the program itself; every other path-like word must stay inside the workspace
      if (i === 0) continue;
      for (const candidate of candidates) {
        const pathLike = candidate.startsWith('/') || isWindowsPath(candidate) || candidate.split(/[\\/]/).includes('..');
        if (pathLike && !DEVICES.has(candidate) && escapes(cwd, candidate)) return deny(`"${candidate}" is outside the workspace.`);
      }
    }
  }
  return ALLOW;
}

/**
 * Decides whether an agent tool call may run in the workspace `cwd`: unknown tools are denied, file tools stay inside `cwd`
 * and never write a `.git` entry, Bash passes the deny rules, a page is fetched from the public web only, a subagent works
 * in this workspace. Which of these tools a run has at all is the adapter's to say. `readDirs` are folders outside it that
 * the reading tools may also open (files an operator attached); nothing is ever written there, and Bash stays inside the workspace.
 */
export function checkToolUse(tool: string, input: unknown, cwd: string, readDirs: readonly string[] = []): ToolDecision {
  const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  // the SDK's own tool for delivering the final structured answer
  if (tool === 'StructuredOutput') return ALLOW;
  // the agent's own list of what it is doing, and a search run by the provider: neither touches this computer
  if (TASK_LIST_TOOLS.includes(tool) || tool === 'WebSearch') return ALLOW;
  // a skill is instructions the run was started with: the operator's own, or the checkout's while they are its base branch's
  if (tool === 'Skill') return ALLOW;
  if (tool === 'WebFetch') return checkAddress(fields.url);
  // a subagent's own calls pass through this check too; a worktree or a cloud copy of its own would be outside it
  if (tool === 'Agent') return fields.isolation === undefined ? ALLOW : deny('A subagent works in this workspace: "isolation" is not available.');
  if (tool === 'Bash') return typeof fields.command === 'string' ? checkCommand(fields.command, cwd) : deny('Bash needs a command.');
  if (!FILE_TOOLS.has(tool)) return deny(`The ${tool} tool is not available in this run.`);
  for (const field of tool === 'Glob' ? [...PATH_FIELDS, 'pattern'] : PATH_FIELDS) {
    const value = fields[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || HOME_REFERENCE.test(value)) return deny(`${tool} may only use paths inside the workspace (${field}).`);
    const readable = READING_TOOLS.has(tool) && readDirs.some((dir) => !escapes(dir, value));
    if (escapes(cwd, value) && !readable) return deny(`${tool} may only use paths inside the workspace (${field}).`);
    if (!READING_TOOLS.has(tool) && DOT_GIT.test(value)) return deny(DOT_GIT_DENIED);
  }
  return ALLOW;
}
