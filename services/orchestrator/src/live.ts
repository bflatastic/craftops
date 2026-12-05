import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createClaudeAdapter, createCodexAdapter, parseCodexPrices } from '@craftops/agent-adapters';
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
 * Real GitHub, providers and workspaces. main.ts imports this module only in live mode,
 * so demo mode never loads a provider package. `secrets` are credentials found here that the core must mask.
 */
export function createLivePorts(config: Config): { ports: Ports; secrets: string[]; notes: string[] } {
  const token = config.github ? null : ghToken();
  const cli = config.agentAuth === 'cli';
  // Codex reports tokens, not money: without this table its spend is estimated at the adapter's deliberately high fallback price
  let prices: ReturnType<typeof parseCodexPrices>;
  try {
    prices = parseCodexPrices(process.env.CRAFTOPS_CODEX_PRICES);
  } catch (err) {
    throw new ConfigError([(err as Error).message]);
  }
  return {
    ports: {
      github: config.github ? createGitHubApp(config.github) : createGitHubUser({ token: token! }),
      // both are offered: an adapter without a credential reports that itself in the setup checklist
      adapters: { claude: createClaudeAdapter({ auth: config.agentAuth }), codex: createCodexAdapter({ auth: config.agentAuth, prices }) },
      workspace: createWorkspaceManager({
        rootDir: join(config.dataDir, 'workspaces'),
        // fixed at the shipped prefix: a policy that names another prefix cannot widen where the service may push
        botPrefix: DEFAULT_POLICY.branches.botPrefix,
        container: config.container,
      }),
    },
    secrets: token ? [token] : [],
    notes: [
      `GitHub     ${config.github ? 'GitHub App' : 'your gh sign-in: CraftOps acts as you, and checks GitHub on a timer (no webhooks)'}`,
      `Agents     ${cli ? 'the Claude Code and Codex logins on this computer (costs shown are estimates)' : 'API keys from the environment'}`,
    ],
  };
}
