import { test } from "node:test";
import assert from "node:assert/strict";
import { chatAppFor, reconcileChatNotice } from "./chat.model.ts";
import { normalizeNotices } from "./rules.ts";

test("legacy notice settings keep shell flash listening off", () => {
  assert.equal(normalizeNotices({ enabled: true }).chatBubbles, false);
  assert.equal(normalizeNotices({ enabled: true, chatBubbles: true }).chatBubbles, true);
});

test("the chat bubble is specific to the two clients", () => {
  assert.equal(chatAppFor("Tencent.Weixin", ""), "wechat");
  assert.equal(chatAppFor("QQ.exe", ""), "qq");
  assert.equal(chatAppFor("QQMusic.exe", "QQ Music"), null);
  assert.equal(chatAppFor("WeCom.exe", "WeCom"), null);
});

test("repeated flashes and a matching toast show once, two real toasts still count", () => {
  const flash = { source: "chat", at: 10 } as const;
  const toast = { source: "windows", at: 15 } as const;
  assert.equal(reconcileChatNotice(flash, "chat", 100), "ignore");
  assert.equal(reconcileChatNotice(flash, "windows", 100), "upgrade");
  assert.equal(reconcileChatNotice(toast, "chat", 100), "ignore");
  assert.equal(reconcileChatNotice(toast, "windows", 100), "new");
  assert.equal(reconcileChatNotice(flash, "chat", 3000), "new");
});
