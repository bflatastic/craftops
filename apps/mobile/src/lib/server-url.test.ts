import { describe, expect, it } from 'vitest';

import { blockedByAts, normalizeServerUrl } from './server-url';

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
