import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redact';

const R = '[REDACTED]';

describe('redactSecrets', () => {
  it.each([
    ['classic GitHub token', `token ghp_${'a1B2'.repeat(9)} used`, `token ${R} used`],
    ['GitHub app/oauth/user/refresh tokens', ['gho', 'ghs', 'ghu', 'ghr'].map((p) => `${p}_${'x9'.repeat(18)}`).join(' '), [R, R, R, R].join(' ')],
    ['fine-grained GitHub token', `github_pat_${'A'.repeat(22)}_${'b'.repeat(40)}`, R],
    ['x-access-token in a URL', 'fatal: unable to access https://x-access-token:ghs_short@github.com/acme/widgets.git', `fatal: unable to access https://${R}@github.com/acme/widgets.git`],
    ['x-access-token without a scheme', 'x-access-token:abc123@github.com', `x-access-token:${R}@github.com`],
    ['URL credentials', 'clone https://user:hunter2@example.com/r.git', `clone https://${R}@example.com/r.git`],
    ['Anthropic key', 'ANTHROPIC_API_KEY=sk-ant-api03-AbCdEf_123456-xyz', `ANTHROPIC_API_KEY=${R}`],
    ['OpenAI key', 'key: sk-proj-abcdefghijklmnopqrstuvwxyz012345', `key: ${R}`],
    ['Authorization header', 'Authorization: Basic dXNlcjpwYXNz\nnext line', `Authorization: ${R}\nnext line`],
    ['git extraheader trace', 'http.extraheader=AUTHORIZATION: bearer abc.def.ghi', `http.extraheader=AUTHORIZATION: ${R}`],
    ['bearer value in JSON', '{"Authorization":"Bearer eyJhbGciOi.payload.sig"}', `{"Authorization":"Bearer ${R}"}`],
    ['PEM private key', 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAKC\n-----END RSA PRIVATE KEY-----\nafter', `before\n${R}\nafter`],
    ['truncated PEM private key', 'x -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg', `x ${R}`],
  ])('masks %s', (_name, input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it('masks caller-supplied literals of 6+ characters, longest first', () => {
    expect(redactSecrets('pw=hunter22 and hunter22-extended, pin 1234', ['hunter22', 'hunter22-extended', '1234'])).toBe(`pw=${R} and ${R}, pin 1234`);
  });

  it('leaves ordinary text alone', () => {
    const text = 'task-runner finished: 12 passed in src/risk-model, see https://example.com/a@b and commit 0123456789abcdef0123456789abcdef01234567';
    expect(redactSecrets(text)).toBe(text);
  });
});
