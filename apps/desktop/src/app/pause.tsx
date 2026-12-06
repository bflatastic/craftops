import { resumeSummary } from '@craftops/contracts';
import { useState } from 'react';
import { ConfirmDialog, toast } from '../ui';
import { useSession } from './session';
import { errorMessage, useGate, useRepos, useServer, useTasks } from './store';

/** Asked before automation starts. Mounted only while open, so the shell does not re-render with every task change. */
function ResumeDialog({ onClose, onConfirm }: { onClose: () => void; onConfirm: () => Promise<void> }) {
  const summary = resumeSummary(useTasks(), useRepos());
  return <ConfirmDialog open onOpenChange={(open) => !open && onClose()} title="Resume automation?" description={summary} confirmLabel="Resume automation" onConfirm={onConfirm} />;
}

/**
 * Global automation pause. Pausing is one click; resuming lets agent runs start again, so it asks first and says which. Never optimistic: `paused` is what the server last confirmed, `pending` is true while the
 * request is in flight, and the value only flips from the server's answer (or its realtime change).
 */
export function usePause() {
  const { api } = useSession().client;
  const server = useServer();
  const gate = useGate();
  // the direction that was asked for: the realtime change can land before the answer, and the label must not flip with it
  const [pending, setPending] = useState<'pause' | 'resume' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // the REST answer can arrive before the realtime change; hold it until the snapshot agrees
  const [confirmed, setConfirmed] = useState<boolean | null>(null);
  const snapshotPaused = server?.paused ?? false;
  if (confirmed !== null && confirmed === snapshotPaused) setConfirmed(null);
  const paused = confirmed ?? snapshotPaused;

  const [asking, setAsking] = useState(false);

  const send = async () => {
    setPending(paused ? 'resume' : 'pause');
    setError(null);
    try {
      const status = await (paused ? api.resume() : api.pause('Paused from the desktop app'));
      setConfirmed(status.paused);
      toast.success(status.paused ? 'Automation paused' : 'Automation resumed');
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error(paused ? 'Could not resume automation' : 'Could not pause automation', message);
    } finally {
      setPending(null);
    }
  };

  const toggle = () => {
    if (pending || gate || !server) return;
    if (paused) setAsking(true);
    else void send();
  };

  /** render once, in the shell */
  const dialog = asking ? <ResumeDialog onClose={() => setAsking(false)} onConfirm={send} /> : null;
  return { paused, pending, error, gate, toggle, dialog, reason: server?.pausedReason ?? null, ready: !!server };
}

export type PauseState = ReturnType<typeof usePause>;
