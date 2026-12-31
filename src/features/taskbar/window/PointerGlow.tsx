import { useLayoutEffect, useRef } from "react";
import { animate, motion, useMotionValue, useSpring, useTransform, useVelocity, type MotionValue } from "motion/react";
import { fade, pointerLight } from "../../../design/motion";
import type { Box } from "../look";
import type { TaskbarSettings } from "../model";

export type BarPointer = { x: number; y: number } | null;

const strength = { off: 0, soft: 0.46, standard: 0.7, strong: 1 };
const ice = "radial-gradient(ellipse 50% 50%, #f3fcff94, #bde7ff65 32%, #76c9ff29 63%, transparent)";
const sky = "radial-gradient(ellipse 50% 50%, #f9feffca, #8ccfff68 36%, #56acff32 64%, transparent)";
const rim = "linear-gradient(90deg, transparent, #b1e3ff70 30%, #f6ffffe0 50%, #b1e3ff70 70%, transparent)";

/** One light in window coordinates. Tiles each clip a slice of the same light under their own icon. */
export function usePointerGlow(
  pointer: MotionValue<BarPointer>,
  level: TaskbarSettings["pointerGlow"],
  boxes: Box[],
  { dark, radius, height, pitch, reduced }: { dark: boolean; radius: number; height: number; pitch: number; reduced: boolean },
) {
  const x = useSpring(0, pointerLight.follow);
  const y = useSpring(0, pointerLight.follow);
  const speed = useVelocity(x);
  const opacity = useMotionValue(0);
  const top = boxes[0]?.y;
  const enabled = level !== "off" && top !== undefined;

  useLayoutEffect(() => {
    if (!enabled) return;
    let inside = false;
    const move = (point: BarPointer) => {
      if (point) {
        // Keep the pool near the centre of the band even when the pointer is on a lifted icon.
        const shift = Math.max(-height / 2, Math.min(height / 2, point.y - top - height / 2)) * 0.36;
        if (inside && !reduced) {
          x.set(point.x);
          y.set(shift);
        } else {
          x.jump(point.x);
          y.jump(shift);
        }
      }
      if (inside === Boolean(point)) return;
      inside = Boolean(point);
      animate(opacity, inside ? strength[level] : 0, inside ? fade : pointerLight.leave);
    };
    move(pointer.get());
    const off = pointer.on("change", move);
    return () => {
      off();
      x.stop();
      y.stop();
      opacity.jump(0);
    };
  }, [enabled, level, pointer, top, height, reduced, x, y, opacity]);

  if (!enabled) return null;
  const width = Math.min(height * 3.3, pitch * 3.25);
  return (
    <GlowSlice boxes={boxes} x={x} speed={speed} width={width} radius={radius} opacity={opacity}>
      <motion.span className="absolute inset-x-0 -inset-y-1/4" style={{ y, background: dark ? ice : sky }} />
    </GlowSlice>
  );
}

function GlowSlice({ boxes, x, speed, width, radius, opacity, children }: {
  boxes: Box[];
  x: MotionValue<number>;
  speed: MotionValue<number>;
  width: number;
  radius: number;
  opacity: MotionValue<number>;
  children: React.ReactNode;
}) {
  const clip = useRef<HTMLSpanElement>(null);
  const bounds = useMotionValue({ left: 0, right: 0 });
  // The bar already observes layout changes for the glass. Never measure during a pointer move.
  useLayoutEffect(() => {
    const { left, right } = clip.current!.getBoundingClientRect();
    bounds.set({ left, right });
  }, [boxes, bounds]);
  const transform = useTransform(() => {
    const { left, right } = bounds.get();
    const centre = x.get();
    const stretch = 1 + Math.min(0.32, Math.abs(speed.get()) / 6000);
    const reach = width * stretch / 2;
    if (centre + reach <= left || centre - reach >= right) return "translateX(-100%)";
    return `translate3d(${centre - left - width / 2}px, 0, 0) scaleX(${stretch})`;
  });
  return (
    <span ref={clip} aria-hidden className="pointer-events-none absolute inset-0 overflow-clip" style={{ borderRadius: radius }}>
      <motion.span className="absolute inset-y-0 left-0" style={{ width, transform, opacity }}>
        {children}
        <span className="absolute inset-x-0 top-0 h-px" style={{ background: rim }} />
        <span className="absolute inset-x-0 bottom-0 h-px opacity-60" style={{ background: rim }} />
      </motion.span>
    </span>
  );
}
