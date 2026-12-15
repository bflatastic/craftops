import signal from '../../src-tauri/app-icon.svg';

/** Decorative beside the app name. Pointer events pass through to the draggable title bar. */
export function CraftOpsIcon({ size }: { size: number }) {
  return <img src={signal} alt="" draggable={false} width={size} height={size} className="pointer-events-none shrink-0" />;
}
