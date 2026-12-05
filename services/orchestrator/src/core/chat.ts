import { join } from 'node:path';
import type { ChatMessage } from '@craftops/contracts';

/** Operator-chosen names never become path syntax. */
const safe = (name: string) => name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(-80) || 'file';

/** Everything attached to one task's messages: the one folder outside the workspace its agents may read. */
export const attachmentDir = (root: string, taskId: string) => join(root, safe(taskId));

export const attachmentPath = (root: string, message: Pick<ChatMessage, 'taskId' | 'id' | 'attachments'>, index: number) =>
  join(attachmentDir(root, message.taskId), safe(message.id), `${index}-${safe(message.attachments[index]?.name ?? '')}`);
