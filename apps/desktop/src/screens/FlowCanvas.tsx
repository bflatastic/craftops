import { LocateFixed, Maximize, Minus, Plus, RotateCcw } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { bounds, fitCamera, neighbor, reveal, wire, zoomAround, type Box, type Camera, type FlowEdge, type Point } from '../lib/flowGeometry';
import { cn, IconButton } from '../ui';

export interface FlowNode extends Box {
  content: ReactNode;
  selected?: boolean;
  active?: boolean;
  fixed?: boolean;
}

interface Props {
  nodes: FlowNode[];
  edges: FlowEdge[];
  footer?: ReactNode;
  label: string;
}

interface Gesture {
  origin: Point;
  camera: Camera;
  node?: Box;
  dragged: boolean;
}

const center = (width: number, height: number) => ({ x: width / 2, y: height / 2 });
const point = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY });

/** Keep pointer updates in the viewport. A drag only changes drawing coordinates, never
 * the scheduler, dependencies, or what the inspector subscribes to. */
export function FlowCanvas({ nodes, edges, footer, label }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [size, setSize] = useState({ width: 1040, height: 620 });
  const [positions, setPositions] = useState<Map<string, Point>>(() => new Map());
  const [manual, setManual] = useState<Camera | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const placed = nodes.map((node) => ({ ...node, ...positions.get(node.id) }));
  const byId = new Map(placed.map((node) => [node.id, node]));
  const selected = placed.find((node) => node.selected);
  const view = manual ?? fitCamera(placed, size, 0.76);
  const camera = !manual && selected ? reveal(view, selected, size) : view;
  const viewport = useRef(camera);
  const { x, y, zoom } = camera;
  const middle = center(size.width, size.height);

  useLayoutEffect(() => { viewport.current = camera; }, [camera]);

  useLayoutEffect(() => {
    const el = host.current!;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width && height) setSize((old) => width === old.width && height === old.height ? old : { width, height });
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(el);
    // Tauri also zooms the whole webview on Ctrl+wheel, so handle that gesture here first.
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      setManual((prev) => {
        const current = prev ?? viewport.current;
        if (e.shiftKey || (e.deltaX && !e.ctrlKey)) return { ...current, x: current.x - (e.deltaX || e.deltaY) * unit, y: current.y - (e.shiftKey ? 0 : e.deltaY * unit) };
        return zoomAround(current, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.008 : 0.0015)), anchor);
      });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener('wheel', wheel); };
  }, []);

  // Keep the same camera when following live output. Only reveal a new selection or a
  // selection that the inspector has just covered.
  const selectedId = selected?.id;
  useLayoutEffect(() => {
    if (!selected) return;
    setManual((current) => current ? reveal(current, selected, size) : null);
  }, [selectedId, size]);

  const zoomBy = (factor: number) => setManual(zoomAround(camera, factor, middle));
  const fit = () => setManual(fitCamera(placed, size));
  const pointers = useRef(new Map<number, Point>());
  const start = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-flow-action]')) {
      gesture.current = null;
      return;
    }
    const el = target.closest<HTMLElement>('[data-flow-id]');
    const node = el && e.button === 0 ? byId.get(el.dataset.flowId!) : undefined;
    pointers.current.set(e.pointerId, point(e));
    gesture.current = { origin: point(e), node: node?.fixed ? undefined : node, camera, dragged: false };
    if (!el || e.pointerType === 'touch') (target.closest('button') ?? e.currentTarget).setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const drag = gesture.current;
    const presses = pointers.current;
    if (!drag || !presses.has(e.pointerId)) return;
    const old = presses.get(e.pointerId)!;
    presses.set(e.pointerId, point(e));
    if (presses.size === 2) {
      const other = [...presses.entries()].find(([id]) => id !== e.pointerId)![1];
      const distance = (p: Point) => Math.hypot(other.x - p.x, other.y - p.y);
      const rect = e.currentTarget.getBoundingClientRect();
      const focus = { x: (old.x + other.x) / 2 - rect.left, y: (old.y + other.y) / 2 - rect.top };
      const next = zoomAround(camera, distance(point(e)) / Math.max(1, distance(old)), focus);
      setManual({ ...next, x: next.x + (e.clientX - old.x) / 2, y: next.y + (e.clientY - old.y) / 2 });
      drag.dragged = true;
      return;
    }
    const dx = e.clientX - drag.origin.x;
    const dy = e.clientY - drag.origin.y;
    if (!drag.dragged && Math.hypot(dx, dy) < 5) return;
    if (!drag.dragged) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setDragging(drag.node?.id ?? '');
      drag.dragged = true;
    }
    if (drag.node) {
      const { node } = drag;
      setManual(drag.camera);
      setPositions((prev) => new Map(prev).set(node.id, { x: node.x + dx / drag.camera.zoom, y: node.y + dy / drag.camera.zoom }));
    } else {
      setManual({ ...drag.camera, x: drag.camera.x + dx, y: drag.camera.y + dy });
    }
  };
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    const presses = pointers.current;
    presses.delete(e.pointerId);
    if (presses.size === 1) gesture.current = { origin: [...presses.values()][0]!, camera, dragged: true };
    if (!presses.size) setDragging(null);
  };

  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') zoomBy(1.2);
    else if (e.key === '-') zoomBy(1 / 1.2);
    else if (e.key === '0') fit();
    else if (e.key.startsWith('Arrow')) {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-flow-id]')?.dataset.flowId;
      const current = id && byId.get(id);
      const target = current ? neighbor(placed, current, e.key) : (selected ?? placed[0]);
      if (target) {
        const element = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-flow-id]')].find((el) => el.dataset.flowId === target.id);
        element?.querySelector('button')?.focus({ preventScroll: true });
      }
    } else return;
    e.stopPropagation();
    e.preventDefault();
  };

  const map = bounds(placed);
  const overflow = map.left * zoom + x < -1 || map.top * zoom + y < -1 || (map.left + map.width) * zoom + x > size.width || (map.top + map.height) * zoom + y > size.height;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={host} role="region" aria-label={label} tabIndex={0}
        className={cn('flow-canvas focus-inset', dragging !== null && 'is-dragging')}
        style={{ backgroundPosition: `${x}px ${y}px`, backgroundSize: `${22 * zoom}px ${22 * zoom}px` }}
        onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish}
        onPointerLeave={(e) => { if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) finish(e); }}
        onClickCapture={(e) => {
          if (gesture.current?.dragged && e.detail) { e.preventDefault(); e.stopPropagation(); }
          gesture.current = null;
        }}
        onKeyDown={keyDown}
      >
        <div className="absolute top-0 left-0 origin-top-left" style={{ transform: `translate(${x}px, ${y}px) scale(${zoom})` }}>
          <svg aria-hidden className="pointer-events-none absolute overflow-visible" width="1" height="1">
            {edges.map(({ from, to, horizontal, kind }) => {
              const a = byId.get(from);
              const b = byId.get(to);
              if (!a || !b) return null;
              const path = wire(a, b, horizontal);
              const hot = a.selected || b.selected;
              return (
                <g key={from + '/' + to} className={cn('flow-wire', kind, hot && 'selected')}>
                  <path d={path} />
                  {kind === 'active' && <path d={path} className="flow-traffic" />}
                  <circle cx={horizontal ? b.x - Math.sign(b.x - a.x) * b.width / 2 : b.x} cy={horizontal ? b.y : b.y - Math.sign(b.y - a.y) * b.height / 2} r="3" />
                </g>
              );
            })}
          </svg>
          {placed.map((n) => (
            <div key={n.id} data-flow-id={n.id} className={cn('flow-node', n.selected && 'is-selected', n.id === dragging && 'is-moving')}
              style={{ left: n.x - n.width / 2, top: n.y - n.height / 2, width: n.width, height: n.height }}
              onFocus={(e) => {
                if (e.target.matches(':focus-visible')) {
                  const next = reveal(camera, n, size);
                  if (next.x !== x || next.y !== y) setManual(next);
                }
              }}
            >{n.content}</div>
          ))}
        </div>
        {overflow && size.width > 520 && (
          <button type="button" data-flow-action aria-label="Recenter diagram" className="flow-minimap" onClick={(e) => {
            if (!e.detail) return fit();
            const rect = e.currentTarget.querySelector('svg')!.getBoundingClientRect();
            setManual({ zoom, x: middle.x - zoom * (map.left + map.width * (e.clientX - rect.left) / rect.width), y: middle.y - zoom * (map.top + map.height * (e.clientY - rect.top) / rect.height) });
          }}>
            <svg aria-hidden width="100%" height="100%" viewBox={`${map.left} ${map.top} ${map.width} ${map.height}`} preserveAspectRatio="none">
              {placed.map((n) => <rect key={n.id} x={n.x - n.width / 2} y={n.y - n.height / 2} width={n.width} height={n.height} rx="10" fill={n.selected ? 'var(--co-accent-text)' : n.active ? 'var(--co-success)' : 'var(--co-border-strong)'} />)}
              <rect x={-x / zoom} y={-y / zoom} width={size.width / zoom} height={size.height / zoom} fill="var(--co-accent)" fillOpacity=".12" stroke="var(--co-accent-text)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            </svg>
          </button>
        )}
      </div>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-3 py-1.5">
        <div className="flex items-center gap-0.5" role="group" aria-label="Diagram controls">
          <IconButton label="Zoom out" keys="-" onClick={() => zoomBy(1 / 1.2)} disabled={zoom <= 0.25}><Minus size={15} /></IconButton>
          <button type="button" className="h-7 w-12 rounded-sm text-sm text-muted hover:bg-raised hover:text-fg" title="Actual size" aria-label="Actual size" onClick={() => zoomBy(1 / zoom)}>{Math.round(zoom * 100)}%</button>
          <IconButton label="Zoom in" keys="+" onClick={() => zoomBy(1.2)} disabled={zoom >= 2.25}><Plus size={15} /></IconButton>
          <span className="mx-1 h-4 w-px bg-line" />
          <IconButton label="Fit diagram" keys="0" onClick={fit}><Maximize size={15} /></IconButton>
          {selected && <IconButton label="Center selection" onClick={() => setManual({ x: middle.x - selected.x, y: middle.y - selected.y, zoom: 1 })}><LocateFixed size={16} /></IconButton>}
          <IconButton label="Reset layout" onClick={() => { setPositions(new Map()); setManual(null); }}><RotateCcw size={15} /></IconButton>
        </div>
        {footer}
      </div>
    </div>
  );
}
