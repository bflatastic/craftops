export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Camera extends Point { zoom: number }
/** Coordinates are node centers in diagram space. */
export interface Box extends Point, Size { id: string }
export interface FlowEdge {
  from: string;
  to: string;
  horizontal?: boolean;
  kind?: 'active' | 'blocker' | 'dependency' | 'handoff';
}

export function bounds(nodes: Box[]) {
  const left = Math.min(...nodes.map((n) => n.x - n.width / 2));
  const top = Math.min(...nodes.map((n) => n.y - n.height / 2));
  const right = Math.max(...nodes.map((n) => n.x + n.width / 2));
  const bottom = Math.max(...nodes.map((n) => n.y + n.height / 2));
  return { left, top, width: right - left, height: bottom - top };
}

export function fitCamera(nodes: Box[], size: Size, minimum = 0.25): Camera {
  if (!nodes.length) return { x: 0, y: 0, zoom: 1 };
  const b = bounds(nodes);
  const zoom = Math.max(minimum, Math.min(1.12, (size.width - 48) / b.width, (size.height - 52) / b.height));
  return { zoom, x: (size.width - b.width * zoom) / 2 - b.left * zoom, y: (size.height - b.height * zoom) / 2 - b.top * zoom };
}

export function zoomAround(camera: Camera, factor: number, anchor: Point): Camera {
  const zoom = Math.min(2.25, Math.max(0.25, camera.zoom * factor));
  return { zoom, x: anchor.x - (anchor.x - camera.x) * zoom / camera.zoom, y: anchor.y - (anchor.y - camera.y) * zoom / camera.zoom };
}

export function reveal(camera: Camera, node: Box, size: Size): Camera {
  const shift = (position: number, start: number, length: number, limit: number) => {
    const center = start + position * camera.zoom;
    const half = length * camera.zoom / 2 + 18;
    return center - half < 0 || center + half > limit ? limit / 2 - position * camera.zoom : start;
  };
  return { ...camera, x: shift(node.x, camera.x, node.width, size.width), y: shift(node.y, camera.y, node.height, size.height) };
}

/** Rounded branches share a stem. The same routing serves horizontal and vertical flows. */
export function wire(a: Box, b: Box, horizontal = false) {
  const point = (u: number, v: number) => horizontal ? `${v},${u}` : `${u},${v}`;
  const x = horizontal ? a.y : a.x;
  const end = horizontal ? b.y : b.x;
  const from = horizontal ? a.x : a.y;
  const to = horizontal ? b.x : b.y;
  const direction = Math.sign(to - from) || 1;
  const y = from + direction * (horizontal ? a.width : a.height) / 2;
  const bottom = to - direction * (horizontal ? b.width : b.height) / 2;
  // A long downward handoff leaves the dependency columns before it turns.
  const mid = !horizontal && bottom - y > 100 ? bottom - 40 : (y + bottom) / 2;
  const radius = Math.min(12, Math.abs(end - x) / 2, Math.abs(bottom - y) / 2);
  const dx = Math.sign(end - x) * radius;
  const dy = Math.sign(bottom - y) * radius;
  const start = `M${point(x, y)}`;
  if (Math.abs(end - x) < 1) return `${start} L${point(end, bottom)}`;
  return `${start} L${point(x, mid - dy)} Q${point(x, mid)} ${point(x + dx, mid)} L${point(end - dx, mid)} Q${point(end, mid)} ${point(end, mid + dy)} L${point(end, bottom)}`;
}

export function neighbor(nodes: Box[], current: Box, key: string) {
  const vertical = key === 'ArrowUp' || key === 'ArrowDown';
  const sign = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1;
  let best: Box | undefined;
  let distance = Infinity;
  for (const node of nodes) {
    const along = sign * (vertical ? node.y - current.y : node.x - current.x);
    if (along <= 0) continue;
    const score = along + 2 * Math.abs(vertical ? node.x - current.x : node.y - current.y);
    if (score < distance) { best = node; distance = score; }
  }
  return best;
}
