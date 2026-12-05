import { readFileSync } from 'node:fs';

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
  installationId?: number;
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** GitHub as the person signed in to the GitHub CLI on this computer. */
export interface GitHubUserConfig {
  /** the output of `gh auth token`; a secret */
  token: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

const PREFIX = 'CRAFTOPS_GITHUB_';

/** Returns null when no GitHub variable is set; throws (naming variables, never values) when only some are. */
export function loadGitHubConfig(env: Record<string, string | undefined>): GitHubAppConfig | null {
  const read = (name: string) => env[PREFIX + name]?.trim() || undefined;
  const appId = read('APP_ID');
  const inlineKey = read('PRIVATE_KEY');
  const keyPath = read('PRIVATE_KEY_PATH');
  const webhookSecret = read('WEBHOOK_SECRET');
  const installation = read('INSTALLATION_ID');
  const baseUrl = read('API_URL');

  if (![appId, inlineKey, keyPath, webhookSecret, installation, baseUrl].some(Boolean)) return null;

  const missing = [
    !appId && 'APP_ID',
    !inlineKey && !keyPath && 'PRIVATE_KEY (or PRIVATE_KEY_PATH)',
    !webhookSecret && 'WEBHOOK_SECRET',
  ].filter(Boolean);
  if (!appId || !webhookSecret || missing.length) {
    throw new Error(`GitHub App is partially configured; missing ${missing.map((name) => PREFIX + name).join(', ')}`);
  }

  const installationId = installation === undefined ? undefined : Number(installation);
  if (installationId !== undefined && !(Number.isSafeInteger(installationId) && installationId > 0)) {
    throw new Error(`${PREFIX}INSTALLATION_ID must be a positive integer`);
  }

  const privateKey = inlineKey ? inlineKey.replaceAll('\\n', '\n') : readFileSync(keyPath as string, 'utf8');
  return { appId, privateKey, webhookSecret, installationId, baseUrl };
}
