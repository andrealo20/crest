
export const CHAT_APP_NAMES = { wechat: "微信", qq: "QQ" } as const;
export type ChatApp = keyof typeof CHAT_APP_NAMES;
export const isChatApp = (app: unknown): app is ChatApp => app === "wechat" || app === "qq";
export const chatNoticeId = (app: ChatApp) => `chat:${app}`;
export const chatAppFromId = (id: string): ChatApp | null => id === "chat:wechat" ? "wechat" : id === "chat:qq" ? "qq" : null;

/** Match known app identities, rather than a substring that also matches WeCom or QQ Music. */
export function chatAppFor(appId: string, name: string): ChatApp | null {
  const id = appId.trim().toLowerCase().split(/[\\/]/).at(-1) ?? "";
  const display = name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
  return chatAppFromId(id)
    ?? (/^(?:tencent\.)?(?:wechat|weixin)(?:\.exe)?$/.test(id) || /^(?:微信|wechat|weixin)(?:\.exe)?$/.test(display) ? "wechat"
      : /^(?:tencent\.)?qq(?:\.exe)?$/.test(id) || /^(?:腾讯)?qq(?:\.exe)?$/.test(display) ? "qq"
      : null);
}

export type ChatSource = "chat" | "windows";
const SAME_BURST_MS = 2500;

/** A toast is better evidence than a flash. Two real toasts, however, can be two messages. */
export function reconcileChatNotice(previous: { source: ChatSource; at: number } | undefined, source: ChatSource, now: number) {
  if (!previous || now < previous.at || now - previous.at >= SAME_BURST_MS) return "new";
  if (source === "chat") return "ignore";
  return previous.source === "chat" ? "upgrade" : "new";
}
