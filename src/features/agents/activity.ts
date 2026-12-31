import type { AgentSession, AgentSource } from "./sessions.ts";

type Request = "approval" | "input" | "attention";
export type SessionSignal = Request | "working" | "completed" | "failed" | "stopped" | "idle";
export interface PreviewSession { id: string; title: string; signal: SessionSignal; since: number }
export interface ActivityBadge {
  phase: "working" | "waiting" | "finished";
  runningCount: number;
  finishedAt: number | null;
  sessions: PreviewSession[];
}
export interface AgentNotice {
  source: AgentSource;
  kind: Request | "completed";
  id: string;
  sessionId: string;
  remaining?: number;
  expiresAt: number;
}
interface Durations {
  agentCompletionNoticeSeconds: number;
  agentActionNoticeSeconds: number;
  agentLingerSeconds: number | "never";
}
export interface Activity {
  badge?: ActivityBadge;
  notice?: AgentNotice;
  hideAt?: number;
}

function request(s: AgentSession): Request {
  if (s.waitingFor === "permission prompt" || s.waitingFor === "sandbox request") return "approval";
  return s.waitingFor === "input needed" ? "input" : "attention";
}

export function expire(state: Activity, now: number): Activity {
  return {
    ...((state.hideAt ?? Infinity) > now && { badge: state.badge, hideAt: state.hideAt }),
    ...(state.notice && state.notice.expiresAt > now && { notice: state.notice }),
  };
}

/** Only a successful snapshot can end work. A vanished row, a CLI error and a terminal
 * session already present on startup are never evidence of a completed task. */
export function advance(state: Activity, sessions: AgentSession[], now: number, options: Durations): Activity {
  const current = expire(state, now);
  const before = current.badge;
  const previous = new Map(before?.phase === "finished" ? [] : before?.sessions.map((s) => [s.id, s]));
  const active: PreviewSession[] = [];
  const ended: PreviewSession[] = [];
  let notice = current.notice;
  let attention: AgentNotice | undefined;
  let stillWaiting = false;
  for (const s of sessions) {
    const old = previous.get(s.key);
    const row = { id: s.key, title: s.title, since: old?.since ?? now };
    if (s.phase === "waiting") {
      const signal = request(s);
      active.push({ ...row, signal });
      if (signal !== old?.signal && !attention) {
        attention = { kind: signal, source: "claude", id: s.key + ":" + now, sessionId: s.key,
          expiresAt: now + options.agentActionNoticeSeconds * 1000 };
      }
      if (notice?.sessionId === s.key && notice.kind === signal) stillWaiting = true;
    } else if (s.phase === "working") {
      active.push({ ...row, signal: "working" });
    } else if (old && s.phase !== "other" && !s.key.startsWith("row:")) {
      const signal = s.phase === "idle" || s.phase === "done" ? "completed" : s.phase;
      ended.push({ ...row, signal });
    }
  }
  if (notice?.kind !== "completed" && !stillWaiting) notice = undefined;
  const done = ended.find((s) => s.signal === "completed");
  if (done) {
    const known = new Set(active.map((s) => s.id));
    for (const row of ended) if (row.signal === "completed") known.add(row.id);
    const allKnown = [...previous.keys()].every((id) => known.has(id));
    notice = { kind: "completed", source: "claude", id: done.id + ":" + now, sessionId: done.id,
      remaining: allKnown && (active.length === 0 || ended.length === 1) ? active.length : undefined, expiresAt: now + options.agentCompletionNoticeSeconds * 1000 };
  }
  if (active.length) {
    const runningCount = active.filter((s) => s.signal === "working").length;
    const phase = runningCount < active.length ? "waiting" : "working";
    return { badge: { phase, runningCount, sessions: active, finishedAt: null }, notice: attention ?? notice };
  }
  if (!ended.length) return before?.phase === "finished" ? current : { notice };
  const hideAt = options.agentLingerSeconds === "never" ? undefined : now + options.agentLingerSeconds * 1000;
  return { badge: { phase: "finished", runningCount: 0, sessions: ended, finishedAt: now }, hideAt, notice };
}
