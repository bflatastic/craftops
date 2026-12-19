import type { AgentAccount, AgentRole, ModelPerformance, Policy, RoleModel, SchedulerInput, Task } from '@craftops/contracts';

type Role = Exclude<AgentRole, 'validate'>;
type Context = Pick<SchedulerInput, 'accounts' | 'now' | 'performance' | 'providerBackoffUntil'>;
type Route = RoleModel & { routingReason?: string; wait?: string };

export function assignment(policy: Policy, task: Task, role: Role): RoleModel {
  const { models, review } = policy;
  const large = task.complexity === 'large';
  if (role === 'implement') {
    if (task.state === 'revising') return models.revise;
    return models.allowComplexEscalation && large ? models.implementComplex : models.implement;
  }
  return role === 'review' && large && review.escalateComplexReview ? models.reviewComplex : models[role];
}

/** Only the account that will receive the next request counts. In particular,
 * a separate Claude family allowance must not throttle unrelated models. */
function usage(account: AgentAccount | undefined, model: string, now: number): number | null {
  if (!account) return null;
  let used: number | null = null;
  for (const limit of account.limits) {
    if (limit.resetsAt && Date.parse(limit.resetsAt) <= now) continue;
    const family = account.provider === 'claude' && limit.label.match(/\b(opus|sonnet|haiku|fable)\b/i)?.[1];
    if (family && !model.toLowerCase().includes(family.toLowerCase())) continue;
    used = Math.max(used ?? 0, limit.percent);
  }
  return used;
}

// Stable assignment across retries, independent of application restarts and queue order.
function cohort(id: string) {
  let hash = 2166136261;
  for (const c of id) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return (hash >>> 0) % 100;
}

/** Only a repeatable benefit can displace a default. A fast model that fails
 * more often or produces more rework cannot win by finishing early. */
function better(a?: ModelPerformance, b?: ModelPerformance) {
  if (!a?.medianMs || !b?.medianMs || Math.min(a.reviewed, b.reviewed) < 20) return false;
  const approval = (s: ModelPerformance) => s.approved / s.reviewed;
  const tokens = (s: ModelPerformance) => (s.inputTokens + s.outputTokens) / s.runs;
  const cached = (s: ModelPerformance) => (s.cacheWriteTokens + s.cacheReadTokens) / s.runs;
  if (tokens(a) + cached(a) > (tokens(b) + cached(b)) * 1.25) return false;
  if (approval(a) < approval(b) || a.succeeded / a.runs + 0.02 < b.succeeded / b.runs) return false;
  return (a.medianMs <= b.medianMs * 0.85 && tokens(a) <= tokens(b) * 1.25) ||
    (tokens(a) <= tokens(b) * 0.8 && a.medianMs <= b.medianMs) ||
    (approval(a) >= approval(b) + 0.1 && a.medianMs <= b.medianMs * 1.1);
}

export function routeModel(input: Context, policy: Policy, task: Task, role: Role, codexWriters = 0): Route {
  const { models } = policy;
  const own = assignment(policy, task, role);
  const { secondary } = models;
  const { now, accounts, providerBackoffUntil } = input;
  const limited = (provider: string) => (providerBackoffUntil[provider] ?? 0) > now;
  const active = (m: RoleModel) => accounts?.find(a => a.provider === m.provider && a.active && a.state === 'ready');
  const adaptive = models.adaptive && !!accounts?.length && own.provider !== 'mock';
  const pressure = (m: RoleModel) => usage(active(m), m.model, now);
  const reserve = 100 - models.reviewReservePercent;
  const blocked = (m: RoleModel): string | undefined => {
    if (limited(m.provider)) return `${m.provider} is rate limited`;
    if (!adaptive) return;
    const account = active(m);
    if (!account && accounts?.some(a => a.provider === m.provider)) return `${m.provider} has no signed-in account`;
    if ((account?.outUntil && Date.parse(account.outUntil) > now) || (pressure(m) ?? 0) >= 100) return `${m.provider} quota is exhausted`;
    if (m.provider !== 'codex' || role === 'review') return;
    const used = pressure(m);
    if (used === null) return;
    if (used >= reserve) return 'Codex quota is reserved for reviews';
    // Avoid sending a whole queue to the same subscription before limits refresh.
    if (models.reviewReservePercent && used >= reserve - 10 && codexWriters >= 2) return 'Protecting Codex review quota while two background runs finish';
  };
  const eligible = (m: RoleModel) => !!active(m)?.email && !blocked(m) && (pressure(m) ?? 100) < 90;
  const why = blocked(own);
  if (why && secondary.provider !== 'none' && secondary.provider !== own.provider) {
    const explicit = { provider: secondary.provider, model: secondary.model };
    if (!blocked(explicit)) return { ...explicit, routingReason: why };
  }
  if (!adaptive) return own;
  const alternate: RoleModel = own.provider === 'claude'
    ? (role === 'review' ? models.review : models.revise)
    : role === 'triage' ? models.triage : role === 'review' || task.complexity === 'large' ? models.implementComplex : models.implement;
  const high = (pressure(own) ?? 0) >= 90;
  if (why || high) {
    // A custom revision assignment can point back at the exhausted provider.
    // Look for a verified alternative of the same role before parking work.
    const alternatives = role === 'implement' ? [alternate, models.revise, models.implement, models.trial]
      : role === 'review' ? [alternate, models.review, models.reviewComplex] : [alternate];
    const next = alternatives.find(m => m.provider !== own.provider && eligible(m));
    if (next) {
      return { ...next, ...(own.reasoningEffort === 'high' && { reasoningEffort: 'high' }), routingReason: why ?? `${own.provider} has used at least 90% of its quota` };
    }
    return why && !limited(own.provider) ? { ...own, wait: why } : own;
  }
  const routine = task.complexity === 'small' && !task.attempts && !task.revision && !task.reviewedSha && task.kind !== 'pr_review';
  if (routine && role === 'review' && own.provider === 'codex' && own.reasoningEffort === 'medium' && eligible(own)) {
    return { ...own, reasoningEffort: 'low', routingReason: 'Small first-pass review' };
  }
  if (role !== 'implement') return own;
  const revision = task.state === 'revising';
  if (!revision && (task.complexity === 'large' || !models.trialPercent)) return own;
  const candidate = revision ? alternate : models.trial;
  if (!eligible(own)) return own;
  const score = (m: RoleModel) => input.performance?.find(row => row.repoId === task.repoId &&
    row.role === (revision ? 'revise' : 'implement') && row.provider === m.provider && row.model === m.model);
  const base = score(own);
  if (routine && !revision && task.kind === 'fix' && own.reasoningEffort !== 'high' &&
      models.revise.provider === 'codex' && eligible(models.revise) && (pressure(models.revise) ?? 100) < reserve - 10 &&
      !better(base, score(models.revise))) {
    return { ...models.revise, routingReason: 'Small fix on the configured correction model' };
  }
  if (!eligible(candidate)) return own;
  const other = score(candidate);
  if (better(other, base)) return { ...candidate, routingReason: 'Better recent results for this work in this repository' };
  if (!revision && !better(base, other) && cohort(task.id) < models.trialPercent &&
      (pressure(candidate) ?? 100) < reserve - 10) return { ...candidate, routingReason: 'Implementation comparison cohort' };
  return own;
}
