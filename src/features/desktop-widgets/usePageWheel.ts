import { useRef, type WheelEvent } from "react";

/** A wheel detent changes pages once. Absorb the tail of a trackpad gesture. */
export function usePageWheel(pageBy: (direction: number) => void) {
  const wheel = useRef({ at: 0, direction: 0, distance: 0, sent: false });
  return (e: WheelEvent) => {
    const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(delta) < 1 || e.ctrlKey) return;
    const state = wheel.current;
    const now = performance.now();
    const direction = Math.sign(delta);
    if (e.deltaMode || now - state.at > 145 || direction !== state.direction) {
      state.sent = false;
      state.distance = 0;
    }
    state.at = now;
    state.direction = direction;
    state.distance += Math.abs(delta);
    if (!state.sent && (e.deltaMode || state.distance >= 24)) {
      state.sent = true;
      pageBy(direction);
    }
  };
}
