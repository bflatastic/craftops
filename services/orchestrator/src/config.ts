import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentAuth } from '@craftops/agent-adapters';
import { DEFAULT_PORT } from '@craftops/contracts';
import { loadGitHubConfig, type GitHubAppConfig } from '@craftops/github';
import type { ContainerConfig } from '@craftops/worker';

export type Env = Record<string, string | undefined>;
export type Mode = 'demo' | 'live';

export interface Config {
  mode: Mode;
  host: string;
  port: number;
  /** demo mode always resolves to a `demo` subfolder, so demo data never mixes with live data */
  dataDir: string;
  tls: { certPath: string; keyPath: string } | null;
  allowedOrigins: string[];
  demoSpeed: number;
  /** null: validation can only run on the host */
  container: ContainerConfig | null;
  /** a dedicated GitHub App when one is configured (holds secrets, never log it); null in live mode means the `gh` sign-in on this computer */
  github: GitHubAppConfig | null;
  /** `cli` (default): the Claude Code and Codex logins saved on this computer. `api-key`: metered keys from the environment. */
  agentAuth: AgentAuth;
}

/** What the Claude and Codex adapters read under CRAFTOPS_AGENT_AUTH=api-key; any one of them is enough. */
export const PROVIDER_CREDENTIALS = ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY'] as const;
const DEFAULT_CONTAINER_IMAGE = 'craftops-worker:latest';

/** Why the server will not start, one plain-language line per problem. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
  }
}

const read = (env: Env, name: string) => env[name]?.trim() || undefined;
/** Literal credentials this process was given: the core masks them wherever text is stored, streamed or published. */
export const knownSecrets = (env: Env): string[] => [...PROVIDER_CREDENTIALS, 'CRAFTOPS_GITHUB_WEBHOOK_SECRET'].flatMap((name) => read(env, name) ?? []);
/** What the console says at startup: the state automation is really in. Live mode is paused until someone starts it from the app, and that choice is kept across restarts. */
export const automationNotice = (paused: boolean): string =>
  paused
    ? 'Automation is PAUSED. Resume it from the app.'
    : 'Automation is RUNNING: a task starts when you start it in the app, or by itself in a repository set to Automatic. Pausing is kept across restarts.';
export const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** `--demo` wins; otherwise live only when CRAFTOPS_MODE says so explicitly. */
export function resolveMode(env: Env, argv: readonly string[]): Mode {
  const raw = read(env, 'CRAFTOPS_MODE')?.toLowerCase() ?? 'demo';
  if (argv.includes('--demo') || raw === 'demo') return 'demo';
  if (raw === 'live') return 'live';
  throw new ConfigError([`CRAFTOPS_MODE must be "demo" or "live", not "${raw}".`]);
}

export function resolveDataDir(env: Env, mode: Mode, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  const explicit = read(env, 'CRAFTOPS_DATA_DIR');
  const base = explicit
    ? resolve(explicit)
    : platform === 'win32'
      ? join(read(env, 'LOCALAPPDATA') ?? join(home, 'AppData', 'Local'), 'CraftOps')
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'CraftOps')
        : join(read(env, 'XDG_DATA_HOME') ?? join(home, '.local', 'share'), 'craftops');
  return mode === 'demo' ? join(base, 'demo') : base;
}

/** Everything `serve` needs, or a ConfigError listing every reason it must not start. */
export function loadConfig(env: Env, argv: readonly string[], platform: NodeJS.Platform = process.platform, home = homedir()): Config {
  const problems: string[] = [];
  const mode = resolveMode(env, argv);
  const host = read(env, 'CRAFTOPS_HOST') ?? '127.0.0.1';

  const port = Number(read(env, 'CRAFTOPS_PORT') ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('CRAFTOPS_PORT must be a port number between 0 and 65535.');

  const demoSpeed = Number(read(env, 'CRAFTOPS_DEMO_SPEED') ?? 1);
  if (!(demoSpeed > 0)) problems.push('CRAFTOPS_DEMO_SPEED must be a number greater than 0.');

  const certPath = read(env, 'CRAFTOPS_TLS_CERT');
  const keyPath = read(env, 'CRAFTOPS_TLS_KEY');
  if (!certPath !== !keyPath) problems.push('Set both CRAFTOPS_TLS_CERT and CRAFTOPS_TLS_KEY, or neither.');
  const tls = certPath && keyPath ? { certPath: resolve(certPath), keyPath: resolve(keyPath) } : null;

  if (!isLoopback(host) && !tls && read(env, 'CRAFTOPS_TRUSTED_PRIVATE_NETWORK') !== '1') {
    problems.push(
      `Refusing to listen on ${host} without TLS: device tokens would cross the network unencrypted. ` +
        'Either set CRAFTOPS_TLS_CERT and CRAFTOPS_TLS_KEY, keep CRAFTOPS_HOST=127.0.0.1, ' +
        'or set CRAFTOPS_TRUSTED_PRIVATE_NETWORK=1 if this address belongs to a Tailscale/WireGuard interface that already encrypts traffic.',
    );
  }

  const runtime = read(env, 'CRAFTOPS_CONTAINER_RUNTIME')?.toLowerCase();
  if (runtime && runtime !== 'docker' && runtime !== 'podman') problems.push('CRAFTOPS_CONTAINER_RUNTIME must be "docker" or "podman" (or unset for host-only validation).');
  const container: ContainerConfig | null = runtime === 'docker' || runtime === 'podman' ? { runtime, image: read(env, 'CRAFTOPS_CONTAINER_IMAGE') ?? DEFAULT_CONTAINER_IMAGE } : null;

  const agentAuth = read(env, 'CRAFTOPS_AGENT_AUTH')?.toLowerCase() ?? 'cli';
  if (agentAuth !== 'cli' && agentAuth !== 'api-key') problems.push('CRAFTOPS_AGENT_AUTH must be "cli" (the Claude Code and Codex logins on this computer) or "api-key".');

  let github: GitHubAppConfig | null = null;
  if (mode === 'live') {
    try {
      // optional: without an App, live mode uses the `gh` sign-in. A half-configured App is still a mistake worth stopping for.
      github = loadGitHubConfig(env);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
    if (agentAuth === 'api-key' && !PROVIDER_CREDENTIALS.some((name) => read(env, name))) problems.push(`CRAFTOPS_AGENT_AUTH=api-key needs at least one AI provider credential: set one of ${PROVIDER_CREDENTIALS.join(', ')}.`);
  }

  if (problems.length) throw new ConfigError(problems);
  return { mode, host, port, dataDir: resolveDataDir(env, mode, platform, home), tls, allowedOrigins: (read(env, 'CRAFTOPS_ALLOWED_ORIGINS') ?? '').split(',').map((o) => o.trim()).filter(Boolean), demoSpeed, container, github, agentAuth: agentAuth as AgentAuth };
}
