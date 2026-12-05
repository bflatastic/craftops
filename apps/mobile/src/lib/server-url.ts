import { DEFAULT_PORT } from '@craftops/contracts';

const ADDRESS = /^(?:(https?):\/\/)?(\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?\/*$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Turns what a person types ("192.168.1.20", "studio.local:7420", "https://ops.example.ts.net/") into a server origin, or null. */
export function normalizeServerUrl(input: string): string | null {
  const match = ADDRESS.exec(input.trim());
  if (!match) return null;
  const [, scheme, host, port] = match;
  if (port && Number(port) > 65535) return null;
  // a bare address means the CraftOps port; an https URL without a port is a reverse proxy on 443
  const suffix = port ? `:${port}` : scheme?.toLowerCase() === 'https' ? '' : `:${DEFAULT_PORT}`;
  return `${(scheme ?? 'http').toLowerCase()}://${host!.toLowerCase()}${suffix}`;
}

/** iOS App Transport Security allows plain http only to IP addresses, `.local` names and single-label hosts. */
export function blockedByAts(origin: string): boolean {
  const host = /^http:\/\/(\[[^\]]+\]|[^:/]+)/.exec(origin)?.[1];
  if (!host) return false;
  return !(host.startsWith('[') || IPV4.test(host) || host.endsWith('.local') || !host.includes('.'));
}

/**
 * Reads the pairing link the desktop app shows as a QR code: `craftops://pair?url=<server>&code=<one-time code>`.
 * null for anything else.
 */
export function parsePairingLink(text: string): { url: string; code: string } | null {
  const query = /^craftops:\/\/pair\/?\?(.+)$/i.exec(text.trim())?.[1];
  if (!query) return null;
  try {
    // by hand: React Native's URLSearchParams is incomplete
    const params = new Map(query.split('&').map((pair): [string, string] => [decodeURIComponent(pair.split('=')[0]!), decodeURIComponent(pair.split('=')[1] ?? '')]));
    const url = normalizeServerUrl(params.get('url') ?? '');
    const code = params.get('code')?.trim();
    return url && code ? { url, code } : null;
  } catch {
    // a malformed escape
    return null;
  }
}
