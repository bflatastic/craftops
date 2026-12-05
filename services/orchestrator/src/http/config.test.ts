import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT } from '@craftops/contracts';
import { ConfigError, automationNotice, isLoopback, knownSecrets, loadConfig, resolveDataDir, type Env } from '../config';

const HOME = join('home', 'ada');
const GITHUB: Env = { CRAFTOPS_GITHUB_APP_ID: '123', CRAFTOPS_GITHUB_PRIVATE_KEY: 'placeholder-key', CRAFTOPS_GITHUB_WEBHOOK_SECRET: 'placeholder-secret' };

const problems = (env: Env, argv: string[] = []): string => {
  try {
    loadConfig(env, argv, 'linux', HOME);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems.join('\n');
    throw err;
  }
  return '';
};

describe('loadConfig', () => {
  it('defaults to demo mode on loopback', () => {
    expect(loadConfig({}, [], 'linux', HOME)).toEqual({
      mode: 'demo',
      host: '127.0.0.1',
      port: DEFAULT_PORT,
      dataDir: join(HOME, '.local', 'share', 'craftops', 'demo'),
      tls: null,
      allowedOrigins: [],
      demoSpeed: 1,
      container: null,
      github: null,
      agentAuth: 'cli',
    });
  });

  it('reads every variable', () => {
    const config = loadConfig(
      { CRAFTOPS_HOST: '::1', CRAFTOPS_PORT: '8443', CRAFTOPS_TLS_CERT: 'cert.pem', CRAFTOPS_TLS_KEY: 'key.pem', CRAFTOPS_ALLOWED_ORIGINS: ' https://a.example , https://b.example,', CRAFTOPS_DEMO_SPEED: '4', CRAFTOPS_CONTAINER_RUNTIME: 'podman', CRAFTOPS_CONTAINER_IMAGE: 'img:1' },
      [],
      'linux',
      HOME,
    );
    expect(config).toMatchObject({ host: '::1', port: 8443, tls: { certPath: resolve('cert.pem'), keyPath: resolve('key.pem') }, allowedOrigins: ['https://a.example', 'https://b.example'], demoSpeed: 4, container: { runtime: 'podman', image: 'img:1' } });
  });

  it('rejects invalid values', () => {
    expect(problems({ CRAFTOPS_MODE: 'production' })).toContain('CRAFTOPS_MODE');
    expect(problems({ CRAFTOPS_PORT: '70000' })).toContain('CRAFTOPS_PORT');
    expect(problems({ CRAFTOPS_TLS_CERT: 'cert.pem' })).toContain('CRAFTOPS_TLS_KEY');
    expect(problems({ CRAFTOPS_CONTAINER_RUNTIME: 'lxc' })).toContain('CRAFTOPS_CONTAINER_RUNTIME');
    expect(problems({ CRAFTOPS_DEMO_SPEED: '0' })).toContain('CRAFTOPS_DEMO_SPEED');
  });

  it('refuses a non-loopback bind without TLS unless the network is declared private', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '100.64.0.7', '::']) {
      expect(problems({ CRAFTOPS_HOST: host })).toContain('without TLS');
      expect(problems({ CRAFTOPS_HOST: host, CRAFTOPS_TRUSTED_PRIVATE_NETWORK: 'yes' })).toContain('without TLS');
      expect(problems({ CRAFTOPS_HOST: host, CRAFTOPS_TRUSTED_PRIVATE_NETWORK: '1' })).toBe('');
      expect(problems({ CRAFTOPS_HOST: host, CRAFTOPS_TLS_CERT: 'cert.pem', CRAFTOPS_TLS_KEY: 'key.pem' })).toBe('');
    }
    for (const host of ['127.0.0.1', '127.0.0.53', 'localhost', '::1']) expect(isLoopback(host)).toBe(true);
    for (const host of ['0.0.0.0', '127.evil.example', '1127.0.0.1', '10.0.0.1']) expect(isLoopback(host)).toBe(false);
  });

  it('never starts live mode by accident', () => {
    // credentials alone do not switch modes
    expect(loadConfig({ ...GITHUB, ANTHROPIC_API_KEY: 'placeholder' }, [], 'linux', HOME).mode).toBe('demo');
    // --demo wins over the environment
    expect(loadConfig({ CRAFTOPS_MODE: 'live' }, ['--demo'], 'linux', HOME)).toMatchObject({ mode: 'demo', github: null });

    // a half-configured GitHub App is a mistake, not a reason to fall back to the gh sign-in
    expect(problems({ CRAFTOPS_MODE: 'live', CRAFTOPS_GITHUB_APP_ID: '123' })).toContain('CRAFTOPS_GITHUB_WEBHOOK_SECRET');
    expect(problems({ CRAFTOPS_MODE: 'live', CRAFTOPS_AGENT_AUTH: 'api-key' })).toMatch(/^CRAFTOPS_AGENT_AUTH=api-key needs at least one AI provider credential/);
    expect(problems({ CRAFTOPS_AGENT_AUTH: 'oauth' })).toContain('CRAFTOPS_AGENT_AUTH must be');
  });

  it('starts live mode on the sign-ins of this computer when nothing else is configured', () => {
    expect(loadConfig({ CRAFTOPS_MODE: 'live' }, [], 'linux', HOME)).toMatchObject({ mode: 'live', github: null, agentAuth: 'cli' });
    // keys in the environment do not change how agents are paid for: only the explicit setting does
    expect(loadConfig({ CRAFTOPS_MODE: 'live', ANTHROPIC_API_KEY: 'placeholder' }, [], 'linux', HOME).agentAuth).toBe('cli');
    expect(loadConfig({ CRAFTOPS_MODE: 'live', CRAFTOPS_AGENT_AUTH: 'api-key', ANTHROPIC_API_KEY: 'placeholder' }, [], 'linux', HOME).agentAuth).toBe('api-key');
  });

  it('starts live mode when it is asked for and fully configured', () => {
    const config = loadConfig({ CRAFTOPS_MODE: 'live', ...GITHUB, CODEX_API_KEY: 'placeholder' }, [], 'linux', HOME);
    expect(config).toMatchObject({ mode: 'live', dataDir: join(HOME, '.local', 'share', 'craftops'), github: { appId: '123', webhookSecret: 'placeholder-secret' } });
  });
});

describe('resolveDataDir', () => {
  it('uses the per-OS application data directory', () => {
    expect(resolveDataDir({ LOCALAPPDATA: join('C:', 'Users', 'ada', 'AppData', 'Local') }, 'live', 'win32', HOME)).toBe(join('C:', 'Users', 'ada', 'AppData', 'Local', 'CraftOps'));
    expect(resolveDataDir({}, 'live', 'win32', HOME)).toBe(join(HOME, 'AppData', 'Local', 'CraftOps'));
    expect(resolveDataDir({}, 'live', 'darwin', HOME)).toBe(join(HOME, 'Library', 'Application Support', 'CraftOps'));
    expect(resolveDataDir({ XDG_DATA_HOME: join('xdg', 'data') }, 'live', 'linux', HOME)).toBe(join('xdg', 'data', 'craftops'));
    expect(resolveDataDir({}, 'live', 'linux', HOME)).toBe(join(HOME, '.local', 'share', 'craftops'));
  });

  it('keeps demo data in its own subfolder, also under an explicit directory', () => {
    expect(resolveDataDir({}, 'demo', 'darwin', HOME)).toBe(join(HOME, 'Library', 'Application Support', 'CraftOps', 'demo'));
    expect(resolveDataDir({ CRAFTOPS_DATA_DIR: join('srv', 'craftops') }, 'live', 'linux', HOME)).toBe(resolve('srv', 'craftops'));
    expect(resolveDataDir({ CRAFTOPS_DATA_DIR: join('srv', 'craftops') }, 'demo', 'linux', HOME)).toBe(resolve('srv', 'craftops', 'demo'));
  });
});

describe('what the startup banner and the core are told', () => {
  it('describes automation as it really is', () => {
    expect(automationNotice(true)).toMatch(/^Automation is PAUSED\./);
    expect(automationNotice(false)).toMatch(/^Automation is RUNNING:/);
    expect(automationNotice(false)).toContain('kept across restarts');
  });

  it('collects the credentials that must never appear in stored or published text', () => {
    expect(knownSecrets({ ANTHROPIC_API_KEY: ' key-a ', OPENAI_API_KEY: '', CRAFTOPS_GITHUB_WEBHOOK_SECRET: 'hook', CRAFTOPS_HOST: 'not-a-secret' })).toEqual(['key-a', 'hook']);
    expect(knownSecrets({})).toEqual([]);
  });
});
