import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Toast } from '@base-ui/react/toast';
import { CircleCheck, CircleX, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, cn, FLOAT } from './base';

// Kept apart from the other overlays: the shell needs these at startup, while menus, selects and tabs load with the screens that use them.

/* ───────────── Confirmation dialog (the only modal in the app) ───────────── */

export interface ConfirmProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** states exactly what will happen */
  description: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** the dialog stays open and shows the real error if this rejects */
  onConfirm: () => Promise<unknown> | void;
}

export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel, danger, onConfirm }: ConfirmProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setError(null);
        onOpenChange(next);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <AlertDialog.Popup className={cn(FLOAT, 'fixed top-1/2 left-1/2 z-50 w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 p-5')}>
          <AlertDialog.Title className="text-md font-semibold">{title}</AlertDialog.Title>
          <AlertDialog.Description render={<div />} className="mt-2 text-muted">
            {description}
          </AlertDialog.Description>
          {error && (
            <p role="alert" className="mt-3 text-danger">
              {error}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Close render={<Button variant="ghost" disabled={pending} />}>Cancel</AlertDialog.Close>
            <Button variant={danger ? 'danger-fill' : 'primary'} pending={pending} onClick={confirm}>
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/* ───────────── Toast: confirmations of completed actions and action errors only ───────────── */

const toasts = Toast.createToastManager();

/**
 * An error toast is in addition to the inline error at the control wherever there is one.
 * `sticky` is for a failure with no inline home (a link that would not open): it stays until dismissed.
 */
export const toast = {
  success: (title: string, description?: string) => toasts.add({ title, description, type: 'success', timeout: 4000 }),
  error: (title: string, description?: string, sticky = false) => toasts.add({ title, description, type: 'error', timeout: sticky ? 0 : 10_000, priority: 'high' }),
};

function ToastList() {
  return Toast.useToastManager().toasts.map((t) => (
    <Toast.Root key={t.id} toast={t} className={cn(FLOAT, 'flex w-80 items-start gap-2 p-3 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0')}>
      {t.type === 'error' ? <CircleX size={16} className="mt-0.5 shrink-0 text-danger" aria-hidden /> : <CircleCheck size={16} className="mt-0.5 shrink-0 text-success" aria-hidden />}
      <Toast.Content className="min-w-0 flex-1">
        <Toast.Title className="font-medium" />
        <Toast.Description className="break-words text-muted" />
      </Toast.Content>
      <Toast.Close aria-label="Dismiss" className="rounded-sm text-faint hover:text-fg">
        <X size={14} aria-hidden />
      </Toast.Close>
    </Toast.Root>
  ));
}

export function Toaster({ children }: { children: ReactNode }) {
  return (
    <Toast.Provider toastManager={toasts}>
      {children}
      <Toast.Portal>
        <Toast.Viewport className="fixed right-4 bottom-4 z-50 flex flex-col gap-2">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}
