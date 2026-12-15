import { createHmac, timingSafeEqual } from 'node:crypto';
import type { GitHubEvent } from '@craftops/contracts';

/** Checks GitHub's `X-Hub-Signature-256` header against the raw request body. */
export function verifyWebhookSignature(secret: string, rawBody: string | Buffer, signatureHeader: string | undefined): boolean {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader ?? '')?.[1];
  // an empty secret would accept anyone's HMAC, so it never verifies
  if (!secret || !given) return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), createHmac('sha256', secret).update(rawBody).digest());
}

const EVENT_KINDS = new Map<string, GitHubEvent['kind']>([
  ['issues', 'issue'],
  ['issue_comment', 'issue'],
  ['pull_request', 'pull_request'],
  ['pull_request_review', 'pull_request'],
  ['pull_request_review_comment', 'pull_request'],
  ['pull_request_review_thread', 'pull_request'],
  ['check_suite', 'check'],
  ['check_run', 'check'],
  ['status', 'check'],
  ['installation', 'installation'],
  ['installation_repositories', 'installation'],
]);

const DELIVERY_ID = /^[\w-]{1,128}$/;
const FULL_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const ACTION = /^[a-z_]{1,64}$/;
const SHA = /^[0-9a-f]{40,64}$/i;

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : undefined);
const matching = (value: unknown, pattern: RegExp) => (typeof value === 'string' && pattern.test(value) ? value : null);
const positiveInt = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);

/**
 * Reduces a delivery to ids, SHAs and names; every value is shape-checked and no free text is copied.
 * Header names are expected lower-cased, as Node delivers them.
 */
export function normalizeWebhook(headers: Record<string, string | string[] | undefined>, payload: unknown): GitHubEvent | null {
  const header = (name: string) => first(headers[name]) ?? headers[name];
  const event = header('x-github-event');
  const deliveryId = matching(header('x-github-delivery'), DELIVERY_ID);
  const body = record(payload);
  const issue = record(body.issue);
  const pull = record(body.pull_request);
  const check = record(body.check_run ?? body.check_suite);

  // a comment on a pull request arrives as issue_comment, but its number is a pull request number
  const kind = event === 'issue_comment' && issue.pull_request != null ? 'pull_request' : ((typeof event === 'string' && EVENT_KINDS.get(event)) || 'other');

  // installation deliveries carry a repository list instead of `repository`; the first entry stands in for it
  const installationRepo = kind === 'installation' ? first(body.repositories) ?? first(body.repositories_added) ?? first(body.repositories_removed) : undefined;
  const fullName = matching(record(body.repository ?? installationRepo).full_name, FULL_NAME);
  if (!deliveryId || !fullName) return null;
  const [owner = '', name = ''] = fullName.split('/');

  return {
    deliveryId,
    repo: { owner, name },
    kind,
    action: matching(body.action, ACTION) ?? '',
    number: positiveInt(pull.number ?? issue.number ?? record(first(check.pull_requests)).number),
    headSha: matching(record(pull.head).sha ?? check.head_sha ?? (event === 'status' ? body.sha : undefined), SHA),
  };
}
