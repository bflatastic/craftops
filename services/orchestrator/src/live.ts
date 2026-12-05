import { join } from 'node:path';
import { createClaudeAdapter, createCodexAdapter, parseCodexPrices } from '@craftops/agent-adapters';
import { DEFAULT_POLICY } from '@craftops/contracts';
import { createGitHubApp } from '@craftops/github';
import { createWorkspaceManager } from '@craftops/worker';
import { ConfigError } from './config';
import type { Config } from './config';
import type { Ports } from './core/types';

/**
 * Real GitHub, providers and workspaces. main.ts imports this module only in live mode,
 * so demo mode never loads a provider package.
 */
export function createLivePorts(config: Config): Ports {
  if (!config.github) throw new Error('Live mode needs the GitHub App configuration');
  // Codex reports tokens, not money: without this table its spend is estimated at the adapter's deliberately high fallback price
  let prices: ReturnType<typeof parseCodexPrices>;
  try {
    prices = parseCodexPrices(process.env.CRAFTOPS_CODEX_PRICES);
  } catch (err) {
    throw new ConfigError([(err as Error).message]);
  }
  return {
    github: createGitHubApp(config.github),
    // both are offered: an adapter without a credential reports that itself in the setup checklist
    adapters: { claude: createClaudeAdapter(), codex: createCodexAdapter({ prices }) },
    workspace: createWorkspaceManager({
      rootDir: join(config.dataDir, 'workspaces'),
      // fixed at the shipped prefix: a policy that names another prefix cannot widen where the service may push
      botPrefix: DEFAULT_POLICY.branches.botPrefix,
      container: config.container,
    }),
  };
}
