import { describe, expect, it } from 'vitest';

import { blockedByAts, normalizeServerUrl, parsePairingLink } from './server-url';

describe('normalizeServerUrl', () => {
  it('assumes http and the CraftOps port for a bare address', () => {
    expect(normalizeServerUrl(' 192.168.1.20 ')).toBe('http://192.168.1.20:7420');
    expect(normalizeServerUrl('Studio.local')).toBe('http://studio.local:7420');
    expect(normalizeServerUrl('http://100.101.102.103/')).toBe('http://100.101.102.103:7420');
  });

  it('keeps an explicit port and an https origin as given', () => {
    expect(normalizeServerUrl('192.168.1.20:8080')).toBe('http://192.168.1.20:8080');
    expect(normalizeServerUrl('HTTPS://ops.example.ts.net/')).toBe('https://ops.example.ts.net');
    expect(normalizeServerUrl('https://ops.example.com:8443')).toBe('https://ops.example.com:8443');
    expect(normalizeServerUrl('[fd7a:115c:a1e0::1]:7420')).toBe('http://[fd7a:115c:a1e0::1]:7420');
  });

  it('rejects anything that is not just a server origin', () => {
    for (const bad of ['', 'ftp://host', 'http://host/path', 'host name', 'host:99999', 'http://', 'user@host', '-host']) expect(normalizeServerUrl(bad), bad).toBeNull();
  });
});

describe('blockedByAts', () => {
  it('allows plain http to IP addresses, .local and single-label hosts', () => {
    for (const ok of ['http://192.168.1.20:7420', 'http://studio.local:7420', 'http://studio:7420', 'http://[fd7a::1]:7420']) expect(blockedByAts(ok), ok).toBe(false);
  });

  it('flags plain http to any other host name, and never https', () => {
    expect(blockedByAts('http://ops.example.ts.net:7420')).toBe(true);
    expect(blockedByAts('https://ops.example.ts.net')).toBe(false);
  });
});

describe('parsePairingLink', () => {
  it('reads the server and the code from the desktop app\'s QR code', () => {
    expect(parsePairingLink('craftops://pair?url=https%3A%2F%2Fpc.example.ts.net&code=ABCD-2345')).toEqual({ url: 'https://pc.example.ts.net', code: 'ABCD-2345' });
    expect(parsePairingLink(' craftops://pair/?code=ABCD-2345&url=192.168.1.20 ')).toEqual({ url: 'http://192.168.1.20:7420', code: 'ABCD-2345' });
  });

  it('refuses everything else', () => {
    for (const text of ['https://example.com/?url=a&code=b', 'craftops://pair', 'craftops://pair?url=https%3A%2F%2Fpc.example.ts.net', 'craftops://pair?url=not%20an%20address&code=ABCD', 'craftops://pair?url=%E0%A4%A&code=ABCD', 'craftops://tasks?url=a.local&code=ABCD']) {
      expect(parsePairingLink(text)).toBeNull();
    }
  });
});
