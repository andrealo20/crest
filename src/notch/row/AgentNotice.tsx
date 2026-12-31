import { useIsPresent } from "motion/react";
import { AGENT_ACTIVITY_SIZE, AgentActivityMark } from "../../features/agents/AgentActivityBadge";
import { openAgentFromBadge, useAgentActivityBadges, type AgentNotice } from "../../features/agents/activity-store";
import { AGENT_NAMES, agentLogo } from "../../features/agents/sessions";
import { t } from "../../i18n";
import { BrandLogo } from "../../ui/brands";
import { useNoticeHover } from "./NoticeButton";

export function agentNoticeLabel({ source, kind, remaining }: AgentNotice): string {
  const vars = { agent: AGENT_NAMES[source] };
  switch (kind) {
    case "completed":
      if (remaining === 0) return t("{agent}: Alle Sitzungen abgeschlossen", vars);
      if (remaining !== undefined) return t("{agent}: 1 Sitzung abgeschlossen, noch {count}", { ...vars, count: remaining });
      return t("{agent} hat die Aufgabe abgeschlossen", vars);
    case "approval": return t("{agent} wartet auf Genehmigung", vars);
    case "input": return t("{agent} wartet auf Eingabe", vars);
    case "attention": return t("{agent} braucht deine Aufmerksamkeit", vars);
  }
}

export function agentNoticeIconSize(_notice: AgentNotice, logoSize: number): number {
  return Math.max(AGENT_ACTIVITY_SIZE, logoSize);
}

/** The same entry point as the mascot; the side column has room only for the icon. */
export function AgentNoticeButton({ notice, label, size, gap }: { notice: AgentNotice; label: string; size: number; gap?: number }) {
  const present = useIsPresent();
  const hover = useNoticeHover();
  const badge = useAgentActivityBadges()[notice.source];
  const iconSize = agentNoticeIconSize(notice, size);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={!present}
      data-agent-notice={present ? "" : undefined}
      className="flex h-full min-w-0 max-w-full items-center justify-center text-label focus-visible:ring-1 focus-visible:ring-accent"
      style={{ gap, pointerEvents: present ? "auto" : "none" }}
      onPointerEnter={hover.onPointerEnter}
      onPointerLeave={hover.onPointerLeave}
      onClick={(event) => {
        event.stopPropagation();
        hover.used();
        void openAgentFromBadge(notice.source, notice.sessionId);
      }}
    >
      {badge && (notice.kind !== "completed" || badge.phase === "finished" || (notice.remaining ?? 0) > 0)
        ? <AgentActivityMark source={notice.source} {...badge} animate={present} />
        : <span className="flex shrink-0 items-center justify-center" style={{ width: iconSize }}><BrandLogo id={agentLogo(notice.source)} size={size} /></span>}
      {gap !== undefined && <span dir="auto" className="min-w-0 truncate text-footnote font-medium">{label}</span>}
    </button>
  );
}
