const MASK = '[REDACTED]';

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, MASK],
  [/\bx-access-token:[^@\s]+@/gi, `x-access-token:${MASK}@`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, `$1${MASK}@`],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(authorization\s*[:=]\s*)[^\r\n]+/gi, `$1${MASK}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${MASK}`],
];

/** Masks credentials in text that is about to be logged, stored or shown. `extra` are literal secrets known to the caller. */
export function redactSecrets(text: string, extra: string[] = []): string {
  let out = text;
  // longest first, so a secret that contains another is masked whole
  for (const secret of extra.filter((s) => s.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(secret).join(MASK);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
