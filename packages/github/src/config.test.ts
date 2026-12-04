import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGitHubConfig } from './config';

const PEM = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
const full = {
  CRAFTOPS_GITHUB_APP_ID: '123',
  CRAFTOPS_GITHUB_PRIVATE_KEY: PEM.replaceAll('\n', '\\n'),
  CRAFTOPS_GITHUB_WEBHOOK_SECRET: 'hook-secret',
};

describe('loadGitHubConfig', () => {
  it('returns null when GitHub is not configured', () => {
    expect(loadGitHubConfig({})).toBeNull();
    expect(loadGitHubConfig({ CRAFTOPS_GITHUB_APP_ID: '  ', PATH: '/usr/bin' })).toBeNull();
  });

  it('unescapes an inline key and reads the optional settings', () => {
    expect(loadGitHubConfig({ ...full, CRAFTOPS_GITHUB_INSTALLATION_ID: '42', CRAFTOPS_GITHUB_API_URL: 'https://ghe.example.test/api/v3' })).toEqual({
      appId: '123',
      privateKey: PEM,
      webhookSecret: 'hook-secret',
      installationId: 42,
      baseUrl: 'https://ghe.example.test/api/v3',
    });
  });

  it('reads the key from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'craftops-github-'));
    try {
      const path = join(dir, 'app.pem');
      writeFileSync(path, PEM);
      const config = loadGitHubConfig({ ...full, CRAFTOPS_GITHUB_PRIVATE_KEY: undefined, CRAFTOPS_GITHUB_PRIVATE_KEY_PATH: path });
      expect(config?.privateKey).toBe(PEM);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('names what is missing, without values, when partially configured', () => {
    const load = () => loadGitHubConfig({ CRAFTOPS_GITHUB_WEBHOOK_SECRET: 'hook-secret', CRAFTOPS_GITHUB_API_URL: 'https://ghe.example.test/api/v3' });
    expect(load).toThrow('CRAFTOPS_GITHUB_APP_ID, CRAFTOPS_GITHUB_PRIVATE_KEY (or PRIVATE_KEY_PATH)');
    expect(load).not.toThrow(/hook-secret/);
    expect(() => loadGitHubConfig({ CRAFTOPS_GITHUB_INSTALLATION_ID: '42' })).toThrow(/partially configured/);
    expect(() => loadGitHubConfig({ ...full, CRAFTOPS_GITHUB_INSTALLATION_ID: 'abc' })).toThrow(/INSTALLATION_ID must be a positive integer/);
  });
});
