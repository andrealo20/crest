import { useEffect } from "react";
import { createStore } from "../../lib/store";
import { settings } from "../../settings/store";
import { agents, useAgentsViewer } from "./store";
import { advance, expire, type Activity } from "./activity";
import type { AgentSource } from "./sessions";

export type { ActivityBadge, AgentNotice } from "./activity";
const activity = createStore<Activity>({});
export const useAgentActivityBadges = () => ({ claude: activity.use((s) => s.badge) });
export const useAgentNotice = () => activity.use((s) => s.notice);
export const selectedSession = createStore<string | null>(null);
export const openAgent = createStore(0);

export function openAgentFromBadge(_source: AgentSource, key?: string) {
  selectedSession.set(key ?? null);
  openAgent.set((n) => n + 1);
}

export function useAgentActivityMonitor(enabled: boolean) {
  useAgentsViewer(enabled);
  useEffect(() => {
    if (!enabled) return;
    let timeout: number | undefined;
    const publish = (state: Activity) => {
      activity.set(state);
      window.clearTimeout(timeout);
      const next = Math.min(state.hideAt ?? Infinity, state.notice?.expiresAt ?? Infinity);
      if (Number.isFinite(next)) timeout = window.setTimeout(() => publish(expire(state, Date.now())), Math.max(0, next - Date.now()));
    };
    const read = () => {
      const { sessions, updatedAt, error, loading } = agents.get();
      if (loading || !updatedAt) return;
      if (error) {
        if (error === "too-old" || error === "not-found") publish({});
        return;
      }
      publish(advance(activity.get(), sessions, Date.now(), settings.get().aiUsage));
    };
    const off = agents.subscribe(read);
    read();
    return () => {
      off();
      window.clearTimeout(timeout);
      activity.set({});
    };
  }, [enabled]);
}
