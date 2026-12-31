import { useEffect, useRef, useState } from "react";
import { useIsPresent } from "motion/react";
import { X } from "../../ui/iconset";
import { noticeHover } from "../../notch/useNotchState";
import { t } from "../../i18n";
import { BrandLogo } from "../../ui/brands";
import { openAgentFromBadge, type ActivityBadge } from "./activity-store";
import { dismissAgentPreview, enterAgent, leaveAgent } from "./preview-hover";
import { AgentMascot } from "./AgentMascot";
import { agentLogo, AGENT_NAMES, type AgentSource } from "./sessions";

/** One slot in either orientation, with the hop contained within the button. */
export const AGENT_ACTIVITY_SIZE = 24;

type MarkProps = ActivityBadge & { source: AgentSource };

export function AgentActivityBadge({ covered, ...mark }: MarkProps & { covered?: boolean }) {
  const { source, phase, runningCount } = mark;
  const ref = useRef<HTMLButtonElement>(null);
  const present = useIsPresent();
  const finished = phase === "finished";
  const interactive = present && !covered;
  useEffect(() => {
    const button = ref.current;
    return () => { if (button) leaveAgent(button); };
  }, [interactive]);
  const status = t(phase === "working" ? "Arbeitet" : phase === "waiting" ? "Braucht dich" : "Leerlauf");
  const agent = AGENT_NAMES[source];
  const label = runningCount > 0
    ? t("{agent} arbeitet, aktive Sitzungen: {count}", { agent, count: runningCount }) + (phase === "waiting" ? ` · ${status}` : "")
    : `${agent}: ${status}`;

  return (
    <button
      type="button"
      ref={ref}
      data-agent-activity-badge={interactive ? source : undefined}
      disabled={!interactive}
      aria-label={label}
      className={`agent-trigger relative flex shrink-0 items-center justify-center rounded-full hover:bg-fill-2 focus-visible:ring-1 focus-visible:ring-accent ${finished ? "text-label-2" : "text-label"}`}
      style={{ width: AGENT_ACTIVITY_SIZE, height: AGENT_ACTIVITY_SIZE, pointerEvents: interactive ? "auto" : "none" }}
      onPointerEnter={(e) => enterAgent(e.currentTarget)}
      onPointerLeave={(e) => leaveAgent(e.currentTarget)}
      onClick={(event) => {
        event.stopPropagation();
        noticeHover.set(true);
        dismissAgentPreview();
        void openAgentFromBadge(source);
      }}
    >
      <AgentActivityMark {...mark} animate={interactive} />
    </button>
  );
}

/** The notice and the badge share one end time, so a notice fading away never replays the gesture. */
export function AgentActivityMark({ source, phase, runningCount, finishedAt, sessions, animate }: MarkProps & { animate: boolean }) {
  const signal = sessions[0]?.signal;
  const failed = signal === "failed";
  const until = finishedAt === null ? 0 : finishedAt + (failed ? 3400 : 1300);
  const [played, setPlayed] = useState(0);
  const gesture = phase === "finished" && until > played && until > Date.now() && (failed || signal === "completed");
  useEffect(() => {
    if (!gesture) return;
    const timer = window.setTimeout(() => setPlayed(until), Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [gesture, until]);
  const pose = phase === "waiting" ? signal === "input" ? "input" : "approval" : gesture ? signal : undefined;

  return (
    <span className="agent-mark pointer-events-none relative flex size-6 shrink-0 items-center justify-center"
      data-pose={animate ? pose : undefined} aria-hidden="true">
      {phase === "finished" && !gesture
        ? <span className="agent-rest"><BrandLogo id={agentLogo(source)} size={17} /></span>
        : <AgentMascot source={source} running={runningCount > 0 && animate} />}
      {pose && pose !== "completed" && (
        <span className="agent-sign">
          {pose === "failed" ? <X weight="bold" size={9} /> : pose === "input" ? "?" : "!"}
        </span>
      )}
    </span>
  );
}
