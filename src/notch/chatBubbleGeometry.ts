import { PANEL_MAX } from "../features/window/panelSize.ts";
import { WINDOW } from "./edge.ts";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** How far the shape's centre can reach to the right in its frame. Native placement clamps the saved offset
 * like display.rs, and the bubble must fit both the monitor and the transparent WebView. */
export function chatBubbleRoom(viewWidth: number, monitorWidth: number, offset: number, native: boolean): number {
  const half = viewWidth / 2;
  if (!native) return half - offset;
  const free = Math.max(0, (monitorWidth - (viewWidth - (WINDOW.along - PANEL_MAX.w))) / 2);
  return Math.min(half, monitorWidth / 2 - clamp(offset, -free, free));
}

type BubbleSize = { radius: number; gap: number; root: number };

/** A little smaller than the island's height, with room for a complete gap after separating. */
export function chatBubbleSize(height: number, available: number): BubbleSize | null {
  const minGap = 3, minRadius = 10;
  const radius = Math.min(20, (height - 4) / 2, (available - minGap) / 2);
  if (radius < minRadius) return null;
  return { radius, gap: Math.min(8, Math.max(minGap, available - 2 * radius)), root: Math.min(13, height / 2 - 2) };
}

/** A circular bead leaves the edge as two Bézier curves pull into a thin neck. The near tip moves back along the same path. */
export function chatBubbleFrame(size: BubbleSize, phase: number) {
  const p = clamp(phase, 0, 1);
  const radius = size.radius * (0.56 + 0.44 * p);
  const x = -(1 - p) * size.radius * 0.82 + p * (size.radius + size.gap);
  const bridgeOpacity = clamp((0.9 - p) / 0.14, 0, 1);
  if (x + radius <= 0 || !bridgeOpacity) return { x, radius, bridgeOpacity: 0, bridge: "" };

  const rootX = -Math.min(9, size.radius * 0.68);
  const spread = 1 - Math.max(0, p - 0.23) / 0.72;
  const root = Math.max(1, size.root * spread);
  const angle = Math.max(0.08, spread * 0.85);
  const joinX = x - radius * Math.cos(angle);
  const joinY = radius * Math.sin(angle);
  // When still mostly inside, show only the circle; the island covers the inner half.
  if (joinX <= rootX) return { x, radius, bridgeOpacity: 0, bridge: "" };
  const reach = joinX - rootX;
  const mid1 = rootX + reach * 0.6, mid2 = joinX - reach * 0.25;
  const neck = Math.max(0.25, joinY * 0.32);
  const bridge = `M ${rootX} ${-root} C ${mid1} ${-root} ${mid2} ${-neck} ${joinX} ${-joinY} L ${joinX} ${joinY} C ${mid2} ${neck} ${mid1} ${root} ${rootX} ${root} Z`;
  return { x, radius, bridgeOpacity, bridge };
}
