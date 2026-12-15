import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writerCapacity, combineAccounts, createClaudeAccounts, createClaudeAdapter, createCodexAccounts, createCodexAdapter, createScreenDriver, parseCodexPrices, startCompilerCache } from '@craftops/agent-adapters';
import { DEFAULT_POLICY } from '@craftops/contracts';
import { createGitHubApp, createGitHubUser } from '@craftops/github';
import { createWorkspaceManager } from '@craftops/worker';
import { ConfigError } from './config';
import type { Config } from './config';
import type { Ports } from './core/types';

/** The token the GitHub CLI is signed in with on this computer. shortcut: read once at startup, so restart the server after signing in as someone else. */
function ghToken(): string {
  try {
    const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    if (token) return token;
  } catch {
    // not installed or not signed in: same answer either way
  }
  throw new ConfigError(['Live mode needs a GitHub sign-in: install the GitHub CLI and run "gh auth login" as the user that runs CraftOps (or configure a GitHub App, see docs/github-app.md).']);
}

/**
 * Who commits are by when CraftOps acts as a person: their GitHub name, and their GitHub no-reply address, which GitHub
 * links to the account without a private email ending up in a commit. Null when the profile cannot be read.
 */
function ghAuthor(): { name: string; email: string } | null {
  try {
    const [id, login, name] = execFileSync('gh', ['api', 'user', '--jq', '[.id, .login, .name // ""] | @tsv'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim().split('\t');
    return id && login ? { name: name || login, email: `${id}+${login}@users.noreply.github.com` } : null;
  } catch {
    return null;
  }
}

/**
 * Real GitHub, providers and workspaces. main.ts imports this module only in live mode,
 * so demo mode never loads a provider package. `secrets` are credentials found here that the core must mask.
 */
export function createLivePorts(config: Config): { ports: Ports; secrets: string[]; notes: string[] } {
  const token = config.github ? null : ghToken();
  // acting as a person, the commits are that person's too; a GitHub App commits as "Automation"
  const author = token ? ghAuthor() : null;
  const cli = config.agentAuth === 'cli';
  // Codex reports tokens, not money: this table overrides the list prices the adapter knows
  let prices: ReturnType<typeof parseCodexPrices>;
  try {
    prices = parseCodexPrices(process.env.CRAFTOPS_CODEX_PRICES);
  } catch (err) {
    throw new ConfigError([(err as Error).message]);
  }
  const compilerCache = startCompilerCache(config.dataDir);
  // one for the whole server: it is what makes runs take turns at the screen
  const screen = createScreenDriver();
  // a key has no plan limits to show and no second sign-in to move to
  const claudeAccounts = cli ? createClaudeAccounts({ root: join(config.dataDir, 'claude-accounts') }) : undefined;
  const codexAccounts = cli ? createCodexAccounts({ root: join(config.dataDir, 'codex-accounts') }) : undefined;
  const accounts = claudeAccounts && codexAccounts && combineAccounts([claudeAccounts, codexAccounts]);
  return {
    ports: {
      screen,
      writerCapacity,
      ...(accounts && { accounts }),
      github: config.github ? createGitHubApp(config.github) : createGitHubUser({ token: token! }),
      // both are offered: an adapter without a credential reports that itself in the setup checklist
      adapters: { claude: createClaudeAdapter({ auth: config.agentAuth, screen, accounts: claudeAccounts }), codex: createCodexAdapter({ auth: config.agentAuth, prices, accounts: codexAccounts }) },
      workspace: createWorkspaceManager({
        rootDir: join(config.dataDir, 'workspaces'),
        // fixed at the shipped prefix: a policy that names another prefix cannot widen where the service may push
        botPrefix: DEFAULT_POLICY.branches.botPrefix,
        container: config.container,
        ...(author && { botIdentity: author }),
      }),
    },
    secrets: token ? [token] : [],
    notes: [
      `GitHub     ${config.github ? 'GitHub App' : `your gh sign-in: CraftOps acts as you${author ? '' : ' (commits are by "Automation": your GitHub profile could not be read)'}, and checks GitHub on a timer (no webhooks)`}`,
      `Agents     ${cli ? 'the Claude Code and Codex logins on this computer (costs shown are estimates)' : 'API keys from the environment'}`,
      `Builds     ${compilerCache ? `tasks share the Rust libraries they compile (${compilerCache})` : 'every task compiles its Rust libraries itself (install sccache to share them)'}`,
    ],
  };
}
