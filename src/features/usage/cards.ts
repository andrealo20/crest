// The AI usage cards: which sources exist, their order and names, and the prices set by hand. Pure, so the settings store can normalise saved data.
import type { UsageId } from "../../platform/services";
import { normalizeModel, validPrices, type Prices } from "./pricing.ts";

const ALL: Record<UsageId, true> = { claude: true, codex: true, gemini: true, cursor: true, openrouter: true, deepseek: true, zai: true };
/** Every source in its default order. */
export const USAGE_IDS = Object.keys(ALL) as UsageId[];

export const AGENT_LINGER_SECONDS = [10, 30, 60, 90, "never"] as const;
export type AgentLingerSeconds = (typeof AGENT_LINGER_SECONDS)[number];
export const AGENT_COMPLETION_NOTICE_SECONDS = [3, 6, 9] as const;
export const AGENT_ACTION_NOTICE_SECONDS = [6, 12, 18] as const;

export interface UsageCards {
  /** Order of the cards (and rings); every id once. Which are shown is `settings.usage`. */
  order: UsageId[];
  /** Names typed by the user; missing = the brand name. */
  names: Partial<Record<UsageId, string>>;
  /** Prices set by hand, by normalised model id, USD per million tokens. */
  prices: Record<string, Prices>;
  /** The pace line under each bar (forecast.ts). On by default: it is only text. */
  forecast: boolean;
  /** A notice in the closed notch when a limit that stood high resets (reset.ts). Off by default. */
  notifyReset: boolean;
  /** Live badges and notices are independent of the Agents toolbar entry. */
  agentActivityEnabled: boolean;
  /** Seconds the agent stays visible after work ends, or until Crest restarts. */
  agentLingerSeconds: AgentLingerSeconds;
  /** How long task completion text stays in the closed notch, independently of the agent icon. */
  agentCompletionNoticeSeconds: (typeof AGENT_COMPLETION_NOTICE_SECONDS)[number];
  /** Maximum time for an approval or input notice while it still needs attention. */
  agentActionNoticeSeconds: (typeof AGENT_ACTION_NOTICE_SECONDS)[number];
}

export const USAGE_CARDS_DEFAULTS: UsageCards = { order: [...USAGE_IDS], names: {}, prices: {}, forecast: true, notifyReset: false,
  agentActivityEnabled: false, agentLingerSeconds: 60, agentCompletionNoticeSeconds: 6, agentActionNoticeSeconds: 12,
};

export const NAME_MAX = 32;

/** Saved data from any older version → a valid value: unknown ids dropped, missing ones appended, bad names and prices removed. */
export function normalizeCards(saved: Partial<UsageCards> | null | undefined): UsageCards {
  const known = new Set<string>(USAGE_IDS);
  const order = [...new Set((Array.isArray(saved?.order) ? saved.order : []).filter((id) => known.has(id)))];
  for (const id of USAGE_IDS) if (!order.includes(id)) order.push(id);
  const names: UsageCards["names"] = {};
  for (const [id, name] of Object.entries(saved?.names ?? {})) {
    if (known.has(id) && typeof name === "string" && name.trim()) names[id as UsageId] = name.trim().slice(0, NAME_MAX);
  }
  const prices: UsageCards["prices"] = {};
  for (const [model, p] of Object.entries(saved?.prices ?? {})) if (model.trim() && validPrices(p)) prices[normalizeModel(model)] = p;
  const agentLingerSeconds = AGENT_LINGER_SECONDS.find((seconds) => seconds === saved?.agentLingerSeconds) ?? USAGE_CARDS_DEFAULTS.agentLingerSeconds;
  const agentCompletionNoticeSeconds = AGENT_COMPLETION_NOTICE_SECONDS.find((seconds) => seconds === saved?.agentCompletionNoticeSeconds) ?? USAGE_CARDS_DEFAULTS.agentCompletionNoticeSeconds;
  const agentActionNoticeSeconds = AGENT_ACTION_NOTICE_SECONDS.find((seconds) => seconds === saved?.agentActionNoticeSeconds) ?? USAGE_CARDS_DEFAULTS.agentActionNoticeSeconds;
  return { agentActivityEnabled: saved?.agentActivityEnabled === true, agentLingerSeconds, agentCompletionNoticeSeconds, agentActionNoticeSeconds,
    order, names, prices, forecast: saved?.forecast !== false, notifyReset: saved?.notifyReset === true };
}

/** The enabled sources in card order. */
export function shownIds(order: UsageId[], enabled: Partial<Record<UsageId, boolean>>): UsageId[] {
  return order.filter((id) => enabled[id]);
}
