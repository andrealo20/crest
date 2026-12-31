import type { AgentSource } from "./sessions";
import "./AgentMascot.css";

// Claude's arms and eyes adapt Agent HUD's procedural bots (Apache-2.0).
function Eyes({ x = 12, y = 12, gap = 2.19, width = 1.55, height = 4.11, square = false }: {
  x?: number; y?: number; gap?: number; width?: number; height?: number; square?: boolean;
}) {
  return (
    <g className="agent-mascot__gaze">
      <g className="agent-mascot__eyes" fill="var(--mascot-eyes, #0d0d0f)">
        <rect x={x - gap - width / 2} y={y - height / 2} width={width} height={height} rx={square ? 0 : width / 2} />
        <rect x={x + gap - width / 2} y={y - height / 2} width={width} height={height} rx={square ? 0 : width / 2} />
      </g>
      <path className="agent-mascot__smile" fill="none" stroke="var(--mascot-eyes, #0d0d0f)"
        strokeWidth="1.2" strokeLinecap="round"
        d={`M${x - gap - 1} ${y} q1 -2 2 0 M${x + gap - 1} ${y} q1 -2 2 0 M${x - 1.6} ${y + 1.7} q1.6 1.9 3.2 0`} />
    </g>
  );
}

function Claude() {
  return (
    <g className="agent-mascot__body-motion">
      <g fill="#d97757">
        <rect x="4.08" y="5.4" width="15.84" height="10.56" rx=".192" />
        <rect className="agent-mascot__arm-left" x="1.44" y="10.68" width="2.68" height="2.64" />
        <rect className="agent-mascot__arm-right" x="19.88" y="10.68" width="2.68" height="2.64" />
        <path d="M5.4 15.91h1.32v2.69H5.4zM8.04 15.91h1.32v2.69H8.04zM14.64 15.91h1.32v2.69h-1.32zM17.28 15.91h1.32v2.69h-1.32z" />
      </g>
      <Eyes y={9.36} gap={4.62} width={1.32} height={2.64} square />
    </g>
  );
}

export function AgentMascot({ source, running }: { source: AgentSource; running: boolean }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      className="agent-mascot"
      data-mascot={source}
      data-mascot-running={running || undefined}
      width="24"
      height="24"
      viewBox="0 0 24 24"
    >
      <Claude />
    </svg>
  );
}
