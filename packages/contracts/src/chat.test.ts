import { describe, expect, it } from 'vitest';
import { CHAT_LIMITS, chatFilesProblem, splitChat, type ChatMessage } from './task';

const message = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, taskId: 't1', role: 'user', agent: null, author: 'phone', text: id, attachments: [], status: 'queued', runId: null, createdAt: '2026-12-05T10:00:00.000Z', ...over });

describe('chat helpers', () => {
  it('keeps in the thread what was answered or is being read, and lists the rest as waiting', () => {
    const messages = [message('answered', { status: 'delivered', runId: 'old' }), message('reply', { role: 'agent', status: 'delivered' }), message('being read', { runId: 'run1' }), message('left by a stopped run', { runId: 'old' }), message('new')];
    const ids = ({ thread, waiting }: ReturnType<typeof splitChat>) => [thread.map((m) => m.id), waiting.map((m) => m.id)];
    expect(ids(splitChat(messages, 'run1'))).toEqual([['answered', 'reply', 'being read'], ['left by a stopped run', 'new']]);
    // no run is working: every unanswered message waits
    expect(ids(splitChat(messages, undefined))).toEqual([['answered', 'reply'], ['being read', 'left by a stopped run', 'new']]);
  });

  it('refuses too many files and too many bytes, and nothing else', () => {
    expect(chatFilesProblem([])).toBeNull();
    expect(chatFilesProblem(Array.from({ length: CHAT_LIMITS.files }, () => ({ size: 1 })))).toBeNull();
    expect(chatFilesProblem(Array.from({ length: CHAT_LIMITS.files + 1 }, () => ({ size: 1 })))).toMatch(/files at most/);
    expect(chatFilesProblem([{ size: CHAT_LIMITS.bytes }])).toBeNull();
    expect(chatFilesProblem([{ size: CHAT_LIMITS.bytes }, { size: 1 }])).toMatch(/MB together/);
  });
});
