import { describe, expect, it, vi } from 'vitest';
import { RunClock, type AgentRunRequest } from '@craftops/contracts';
import { classifyFailure, extractJson, runAgent } from './shared';

it('times out silent writers using active time and exempts foreground builds', async () => {
  vi.useFakeTimers();
  try {
    const minute = 60_000;
    const timeoutMs = 90 * minute;
    const clock = new RunClock(timeoutMs);
    const req = { cwd: '.', role: 'implement', limits: { timeoutMs } } as AgentRunRequest;
    const result = runAgent(req, { signal: new AbortController().signal, clock, onEvent: () => {} }, '', async run => {
      clock.enterQueue();
      await vi.advanceTimersByTimeAsync(20 * minute);
      clock.leaveQueue();
      expect(run.controller.signal.aborted).toBe(false);
      run.tool('Bash', 'cargo test');
      await vi.advanceTimersByTimeAsync(25 * minute);
      expect(run.controller.signal.aborted).toBe(false);
      run.tool('Read', 'src/main.rs');
      await vi.advanceTimersByTimeAsync(15 * minute);
      expect(run.controller.signal.aborted).toBe(true);
      return run.fail('cancelled', 'stopped');
    });
    expect(await result).toMatchObject({ status: 'timeout', failureDetail: expect.stringContaining('activity') });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe('extractJson', () => {
  it.each([
    ['plain', '{"a":1}', { a: 1 }],
    ['padded', '\n  {"a":[1,2]}  \n', { a: [1, 2] }],
    ['fenced', 'Here you go:\n```json\n{"verdict":"approve"}\n```\nDone.', { verdict: 'approve' }],
    ['embedded', 'Result: {"a":{"b":"}"}} — end', { a: { b: '}' } }],
  ])('reads %s JSON', (_name, text, value) => {
    expect(extractJson(text)).toEqual({ ok: true, value });
  });

  it.each(['', 'no json here', '{"a":', '42', '"text"', 'null'])('rejects %j', (text) => {
    expect(extractJson(text)).toEqual({ ok: false });
  });
});

describe('classifyFailure', () => {
  it.each([
    ['429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit"}}', undefined, 'rate_limit', null],
    ['Overloaded', 529, 'rate_limit', null],
    ['Rate limit reached for model in organization org-x on tokens per min. Please try again in 1.5s.', undefined, 'rate_limit', 1500],
    ['Too Many Requests (retry-after: 30)', undefined, 'rate_limit', 30_000],
    ['stream error: try again in 250ms', 429, 'rate_limit', 250],
    ["You've hit your usage limit. Try again in 3 hours.", undefined, 'quota', 10_800_000],
    ["You've hit your usage limit. Try again in 2 days.", undefined, 'quota', 172_800_000],
    ['You exceeded your current quota, please check your plan and billing details. status 429', undefined, 'quota', null],
    ['Your credit balance is too low to access the API', 400, 'quota', null],
    ['unexpected status 401 Unauthorized', undefined, 'auth', null],
    ['Invalid API key · Please run /login', undefined, 'auth', null],
    ['authentication_error: invalid x-api-key', undefined, 'auth', null],
    ['forbidden', 403, 'auth', null],
    ['Codex Exec exited with code 1: internal error', undefined, 'provider_error', null],
    ['Internal server error', 500, 'provider_error', null],
  ])('%s → %s', (text, status, failureClass, retryAfterMs) => {
    expect(classifyFailure(text, status)).toEqual({ failureClass, retryAfterMs });
  });
});
