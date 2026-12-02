// 「新会话默认启用智能体协作」的判定与落库测试。
import test from "node:test";
import assert from "node:assert/strict";

import {
  applyTeamMode,
  readTeamFlag,
  recordedTeamMode,
  teamDefaultVerdict,
  TEAM_MODE_EVENT,
} from "../lib/team.js";

/**
 * 造一个字段级 volatile 引用。
 * @param {unknown} value - 初始值。
 * @returns {{get: Function, set: Function}} 引用。
 */
function fieldRef(value) {
  let current = value;
  return {
    get: () => current,
    set: (next) => {
      current = next;
    },
  };
}

/**
 * 造一个 session 桩。
 * @param {object} options - 覆盖项。
 * @returns {object} session 桩与读取器。
 */
function stubSession(options = {}) {
  const events = options.events ?? [];
  const session = {
    id: options.id ?? "s1",
    header: options.header ?? {},
    firstLiveSeq: options.firstLiveSeq ?? 0,
    eventAt: (seq) => events[seq],
    snapshotEvents: () => events,
    append: (type, data) => {
      events.push({ type, data, seq: events.length });
    },
  };
  return { session, events };
}

test("readTeamFlag：字段级 volatile 与普通对象都能读到真值", () => {
  assert.equal(readTeamFlag({ teamOnNewSession: fieldRef(true) }), true);
  assert.equal(readTeamFlag({ teamOnNewSession: true }), true);
  assert.equal(readTeamFlag({ teamOnNewSession: fieldRef(false) }), false);
  assert.equal(readTeamFlag({ teamOnNewSession: "true" }), false);
  assert.equal(readTeamFlag({}), false);
  assert.equal(readTeamFlag(null), false);
  assert.equal(readTeamFlag(undefined), false);
  assert.equal(readTeamFlag({ get: () => ({ teamOnNewSession: true }) }), true);
});

test("teamDefaultVerdict：全新主会话放行", () => {
  const { session } = stubSession();
  assert.deepEqual(teamDefaultVerdict({ session }), { ok: true });
});

test("teamDefaultVerdict：子代理 / 子会话 / seed / 有历史都拒绝", () => {
  const sub = stubSession({ header: { origin: "subagent" } });
  assert.equal(teamDefaultVerdict({ session: sub.session }).reason, "subagent");

  const child = stubSession({ header: { parentSession: "p1" } });
  assert.equal(teamDefaultVerdict({ session: child.session }).reason, "child-session");

  const seededHeader = stubSession({ header: { isSeeded: true } });
  assert.equal(teamDefaultVerdict({ session: seededHeader.session }).reason, "seeded");

  // 恢复边界标记（session/end-seed，data 不带 inherited）不再排除：
  // Web 新建空白会话走 agents.resume() 就是这种形状，必须放行。
  const restoreMarker = stubSession({
    firstLiveSeq: 1,
    events: [{ type: "session/end-seed", data: {} }],
  });
  assert.deepEqual(teamDefaultVerdict({ session: restoreMarker.session }), { ok: true });

  // 跑过轮次的会话排除。
  const ranTurn = stubSession({
    firstLiveSeq: 3,
    events: [{ type: "turn/start", data: { turn: 1 } }],
  });
  assert.equal(teamDefaultVerdict({ session: ranTurn.session }).reason, "ran-turn");
});

test("teamDefaultVerdict：已显式选过协作的不覆盖", () => {
  const { session } = stubSession({
    events: [{ type: TEAM_MODE_EVENT, data: { enabled: false } }],
  });
  assert.equal(teamDefaultVerdict({ session }).reason, "already-selected");
});

test("recordedTeamMode：读最后一条 team/mode", () => {
  const { session } = stubSession({
    events: [
      { type: TEAM_MODE_EVENT, data: { enabled: true } },
      { type: "user/message", data: {} },
      { type: TEAM_MODE_EVENT, data: { enabled: false } },
    ],
  });
  assert.equal(recordedTeamMode(session), false);

  const none = stubSession({ events: [{ type: "user/message", data: {} }] });
  assert.equal(recordedTeamMode(none.session), undefined);
});

test("applyTeamMode：写事件并 flush", async () => {
  const { session, events } = stubSession();
  const flushed = [];
  const ctx = { sessions: { flush: async (s) => { flushed.push(s.id); return true; } } };

  assert.equal(await applyTeamMode(ctx, { session }, true), true);
  assert.deepEqual(events, [{ type: TEAM_MODE_EVENT, data: { enabled: true }, seq: 0 }]);
  assert.deepEqual(flushed, ["s1"]);
});

test("applyTeamMode：值没变则不重复写事件", async () => {
  const { session, events } = stubSession({
    events: [{ type: TEAM_MODE_EVENT, data: { enabled: true } }],
  });
  const ctx = { sessions: { flush: async () => true } };

  assert.equal(await applyTeamMode(ctx, { session }, true), false);
  assert.equal(events.length, 1);
});

test("teamDefaultVerdict：Web resume 路径（日志里只有恢复边界标记）算全新", () => {
  // Web 新建空白会话走 agents.resume()，恢复出来的会话日志里已有一条
  // session/end-seed（data 为 {}，是恢复边界标记而非继承历史），
  // 于是 firstLiveSeq === 1。这种会话必须放行。
  const { session } = stubSession({
    firstLiveSeq: 1,
    events: [{ type: "session/end-seed", data: {} }],
  });
  assert.deepEqual(teamDefaultVerdict({ session }), { ok: true });
});

test("teamDefaultVerdict：跑过轮次的旧会话不放行", () => {
  const { session } = stubSession({
    firstLiveSeq: 3,
    events: [
      { type: "session/end-seed", data: {} },
      { type: "turn/start", data: { turn: 1 } },
      { type: "turn/end", data: { turn: 1 } },
    ],
  });
  assert.equal(teamDefaultVerdict({ session }).reason, "ran-turn");
});

test("teamDefaultVerdict：fork 子会话（isSeeded）不放行", () => {
  const { session } = stubSession({
    header: { isSeeded: true },
    firstLiveSeq: 5,
    events: [{ type: "session/end-seed", data: { inherited: true } }],
  });
  assert.equal(teamDefaultVerdict({ session }).reason, "seeded");
});
