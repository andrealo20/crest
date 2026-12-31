import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, expire, type Activity } from "./activity.ts";
import type { AgentSession } from "./sessions.ts";

const opts = { agentCompletionNoticeSeconds: 6, agentActionNoticeSeconds: 12, agentLingerSeconds: 60 };
function row(key: string, phase: AgentSession["phase"], waitingFor: string | null = null): AgentSession {
  return { key, phase, waitingFor, sessionId: null, title: key, kind: "interactive", startedAt: null, state: null, status: null, cwd: "" };
}
const first = row("a", "working");
const second = row("b", "working");
const done = row("a", "idle");
const read = (state: Activity, at: number, ...list: AgentSession[]) => advance(state, list, at, opts);

test("an idle row at startup, a missing session and a failed turn do not imply success", () => {
  assert.equal(read({}, 1, done).badge, undefined);
  const busy = read({}, 1, first);
  assert.equal(read(busy, 2).notice, undefined);
  assert.equal(read(busy, 2, row("a", "failed")).notice, undefined);
  assert.equal(read(busy, 2, row("a", "other")).notice, undefined);
});

test("the last completion rests the badge, separate from the text deadline", () => {
  const two = read({}, 1, first, second);
  assert.equal(read(two, 2, done).notice?.remaining, undefined);
  const one = read(two, 2, done, second);
  assert.equal(one.badge?.phase, "working");
  assert.equal(one.notice?.remaining, 1);
  assert.equal(read(one, 3, done, second).notice?.id, one.notice?.id);
  const end = read(one, 4, done, row("b", "done"));
  assert.equal(end.notice?.remaining, 0);
  assert.equal(end.badge?.phase, "finished");
  assert.equal(expire(end, 6004).notice, undefined);
  assert.ok(expire(end, 6004).badge);
  assert.equal(expire(end, 60004).badge, undefined);
  const keep = advance(one, [done, row("b", "done")], 4, { ...opts, agentLingerSeconds: "never" });
  assert.ok(expire(keep, 60004).badge);
});

test("a request is shown once, replaced if it changes, and dismissed when resolved", () => {
  const waiting = row("a", "waiting", "permission prompt");
  const s = read({}, 1, waiting, second);
  assert.equal(s.notice?.kind, "approval");
  assert.equal(s.badge?.phase, "waiting");
  assert.equal(read(s, 12001, waiting, second).notice, undefined);
  const input = read(s, 2, row("a", "waiting", "input needed"), second);
  assert.equal(input.notice?.kind, "input");
  assert.equal(read(input, 3, first, second).notice, undefined);
});
