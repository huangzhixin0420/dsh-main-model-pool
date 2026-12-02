// fresh 主会话判定测试。
import test from "node:test";
import assert from "node:assert/strict";

import { freshVerdict, isFreshMainSession } from "../lib/fresh.js";

/**
 * 造一个最小 session 桩。
 * @param {object} over - 覆盖字段。
 * @returns {object} session。
 */
function sessionOf(over = {}) {
  return {
    id: "s1",
    header: {},
    firstLiveSeq: 0,
    eventAt: () => undefined,
    snapshotEvents: () => [],
    ...over,
  };
}

test("普通新会话是 fresh 主会话", () => {
  assert.equal(isFreshMainSession({ session: sessionOf() }), true);
  assert.deepEqual(freshVerdict(sessionOf()), { ok: true });
});

test("已经跑过 turn/start 的会话不是 fresh", () => {
  const session = sessionOf({
    snapshotEvents: () => [{ type: "turn/start", data: { turn: 1 } }],
  });
  assert.equal(isFreshMainSession(session), false);
  assert.equal(freshVerdict(session).reason, "ran-turn");
});

test("Web resume 路径的会话是 fresh（日志里只有恢复边界标记）", () => {
  // Web 新建空白会话走 agents.resume()，恢复出来的会话日志里已有一条
  // session/end-seed（data 为 {}，是恢复边界标记而非继承历史），
  // firstLiveSeq 已是 1。这种会话必须判为 fresh，否则模型池在 Web 上
  // 从来不分配模型。
  const session = sessionOf({
    firstLiveSeq: 1,
    eventAt: (seq) => (seq === 0 ? { type: "session/end-seed", data: {} } : undefined),
    snapshotEvents: () => [{ type: "session/end-seed", data: {} }],
  });
  assert.equal(isFreshMainSession(session), true);
  assert.deepEqual(freshVerdict(session), { ok: true });
});

test("fork 子会话的继承切点标记（inherited: true）不单独排除，靠 isSeeded 判", () => {
  const session = sessionOf({
    header: { isSeeded: true },
    firstLiveSeq: 4,
    eventAt: (seq) => (seq === 0 ? { type: "session/end-seed", data: { inherited: true } } : undefined),
    snapshotEvents: () => [{ type: "session/end-seed", data: { inherited: true } }],
  });
  assert.equal(isFreshMainSession(session), false);
  assert.equal(freshVerdict(session).reason, "seeded");
});

test("子代理（origin=subagent）不是 fresh", () => {
  const session = sessionOf({ header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(isFreshMainSession(session), false);
  assert.equal(freshVerdict(session).reason, "subagent");
});

test("有 parentSession 的子会话不是 fresh", () => {
  const session = sessionOf({ header: { parentSession: "parent" } });
  assert.equal(isFreshMainSession(session), false);
  assert.equal(freshVerdict(session).reason, "child-session");
});

test("fork / 带 seed（header.isSeeded）的会话不是 fresh", () => {
  const session = sessionOf({ header: { isSeeded: true } });
  assert.equal(isFreshMainSession(session), false);
  assert.equal(freshVerdict(session).reason, "seeded");
});

test("恢复出来的空会话（firstLiveSeq 不为 0、无 turn）是 fresh", () => {
  // 恢复边界标记本身不是历史内容；只有跑过 turn 才算旧会话。
  const session = sessionOf({
    firstLiveSeq: 12,
    snapshotEvents: () => [{ type: "session/end-seed", data: {} }],
  });
  assert.equal(isFreshMainSession(session), true);
});

test("读事件失败时按空日志处理，不误伤普通新会话", () => {
  const session = sessionOf({
    firstLiveSeq: undefined,
    snapshotEvents: () => [],
  });
  assert.equal(isFreshMainSession(session), true);
});

test("读事件抛错时按空日志处理，不误伤普通新会话", () => {
  const session = sessionOf({
    eventAt: () => {
      throw new Error("read failed");
    },
    snapshotEvents: () => {
      throw new Error("read failed");
    },
  });
  assert.equal(isFreshMainSession(session), true);
});

test("没有 session / header 时返回 false", () => {
  assert.equal(isFreshMainSession(undefined), false);
  assert.equal(freshVerdict(undefined).reason, "no-session");
  assert.equal(isFreshMainSession({ session: { id: "x" } }), false);
  assert.equal(freshVerdict({ session: { id: "x" } }).reason, "no-header");
});
