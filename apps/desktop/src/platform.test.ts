import { describe, expect, it } from 'vitest';
import { isAllowedUrl } from './platform';
import { validateServerUrl } from './screens/Pairing';

describe('isAllowedUrl', () => {
  const server = 'https://craftops.example.com';
  it('allows https GitHub and the configured server only', () => {
    expect(isAllowedUrl('https://github.com/acme/app/pull/1', null, true)).toBe(true);
    expect(isAllowedUrl(`${server}/api/v1/health`, server, true)).toBe(true);
    expect(isAllowedUrl('http://github.com/acme/app', null, true)).toBe(false);
    expect(isAllowedUrl('https://github.com.evil.test/x', server, true)).toBe(false);
    expect(isAllowedUrl('https://evil.test/', server, true)).toBe(false);
    expect(isAllowedUrl('javascript:alert(1)', server, true)).toBe(false);
    expect(isAllowedUrl('not a url', server, true)).toBe(false);
  });
  it('never hands an http server URL to the native opener', () => {
    expect(isAllowedUrl('http://127.0.0.1:7420/', 'http://127.0.0.1:7420', true)).toBe(false);
    expect(isAllowedUrl('http://127.0.0.1:7420/', 'http://127.0.0.1:7420', false)).toBe(true);
  });
});

describe('validateServerUrl', () => {
  it('accepts loopback http and remote https, and explains everything else', () => {
    expect(validateServerUrl('http://127.0.0.1:7420')).toBeNull();
    expect(validateServerUrl(' http://localhost:7420 ')).toBeNull();
    expect(validateServerUrl('https://craftops.example.com')).toBeNull();
    expect(validateServerUrl('http://craftops.example.com')).toMatch(/https/);
    expect(validateServerUrl('ftp://craftops.example.com')).toMatch(/http/);
    expect(validateServerUrl('craftops')).toMatch(/full URL/);
  });
});
