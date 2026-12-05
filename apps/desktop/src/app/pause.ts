import { useState } from 'react';
import { toast } from '../ui';
import { useSession } from './session';
import { errorMessage, useGate, useServer } from './store';

/**
 * Global automation pause. Never optimistic: `paused` is what the server last confirmed, `pending` is true while the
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

  const toggle = async () => {
    if (pending || gate || !server) return;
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

  return { paused, pending, error, gate, toggle, reason: server?.pausedReason ?? null, ready: !!server };
}

export type PauseState = ReturnType<typeof usePause>;
