import { createStore } from "../../lib/store";
import { overAgent } from "../../notch/useNotchState";
import type { AgentSource } from "./sessions";

export interface PreviewAnchor { source: AgentSource; button: HTMLElement }
export const agentPreview = createStore<PreviewAnchor | null>(null);

let pending: HTMLElement | null = null;
let dwell: number | undefined;
let leave: number | undefined;

export function dismissAgentPreview() {
  window.clearTimeout(dwell);
  window.clearTimeout(leave);
  pending = null;
  agentPreview.set(null);
  overAgent.set(false);
}

export function enterAgent(button: HTMLElement) {
  const source = button.dataset.agentActivityBadge as AgentSource | undefined;
  if (!source) return;
  window.clearTimeout(leave);
  if (pending === button) return;
  window.clearTimeout(dwell);
  pending = button;
  overAgent.set(true);
  const current = agentPreview.get();
  if (current?.button === button) return;
  dwell = window.setTimeout(() => {
    if (!button.isConnected || button.dataset.agentActivityBadge !== source) return dismissAgentPreview();
    agentPreview.set({ source, button });
  }, current ? 65 : 300);
}

export function enterPreview() {
  window.clearTimeout(dwell);
  window.clearTimeout(leave);
  pending = null;
}

export function leaveAgent(button?: HTMLElement) {
  if (button && pending !== button) return;
  if (!overAgent.get()) return;
  window.clearTimeout(dwell);
  window.clearTimeout(leave);
  pending = null;
  if (!agentPreview.get()) return dismissAgentPreview();
  leave = window.setTimeout(dismissAgentPreview, 200);
}
