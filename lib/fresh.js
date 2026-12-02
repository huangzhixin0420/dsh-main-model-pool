/**
 * 判定一个 agent 是否属于「需要选模型的新建主会话」。
 *
 * 判据（2026-12-02 修正）：
 *
 * **全新会话 = 没跑过轮次**，而不是「事件日志为空」。
 *
 * 原先照抄官方 `dsh-tool-subagent/lib/model-selection-settings.js:96`
 * 的 `target.firstLiveSeq === 0 && target.eventAt(SessionSeq(0))?.type !==
 * "session/end-seed"`。那个判据是给**子代理选模型**用的保守口径，
 * 拿来判主会话会错：
 *
 * - Web 里「新建会话」在空白会话场景会走 `agents.resume()`
 *   （`dsh-api-session-controller/src/agent.ts:367`），恢复出来的会话日志里
 *   已有一条 `session/end-seed`（data 为 `{}`，由
 *   `dsh-session/src/index.ts:731` 补的**恢复边界标记**），
 *   于是 `firstLiveSeq === 1`，照抄就会被误判成「有历史」——
 *   **模型池因此在 Web 上从来没分配过模型**。
 * - 那条 `session/end-seed` 不带 `inherited: true`：带 `inherited: true`
 *   才是 fork 子会话的继承切点（`dsh-session/src/types.ts:413-435`）。
 * - 真正区分「全新」与「旧会话」的是有没有 turn——官方
 *   `dsh-api-session-controller` 的 `isBlank()`（`src/agent.ts:417`）
 *   用 `ctx.agents.turnBoundaryOf(session)`：
 *   `openTurnStartSeq === null && lastTurn === 0`。
 *
 * **绝不能按 `agent/created` 的 `source` 判断。** Web 里「新建会话」在空白
 * 会话场景会走 `agents.resume()`，`source` 是 `"resume"`，但会话本身仍是
 * 全新的；反过来，带历史事件的 resume 即使 `source` 是 `"startup"` 也不能
 * 重新分配。
 *
 * 排除三类（设计稿第 7 条）：
 * 1. 子代理：`header.origin === "subagent"` 或存在 `header.parentSession`；
 * 2. fork / 带继承历史的子会话：`header.isSeeded === true`；
 * 3. 已经跑过轮次：日志里出现过 `turn/start`。
 *
 * @module dsh-main-model-pool/fresh
 */

/**
 * 兼容传入 agent 或 session。
 * @param {object|undefined} input - agent 或 session。
 * @returns {object|undefined} session。
 */
function sessionOf(input) {
  if (input === null || typeof input !== "object") return undefined;
  // agent 的 session 一定有 header；session 自己也一定有 header。
  if (input.session !== undefined && input.session !== null) return input.session;
  return input;
}

/**
 * 读自有事件；读不到就当作空数组。
 * @param {object} session - Session。
 * @returns {Array<object>} 事件数组。
 */
function liveEventsOf(session) {
  try {
    if (typeof session.snapshotEvents !== "function") return [];
    return session.snapshotEvents(0) ?? [];
  } catch {
    return [];
  }
}

/**
 * 给出 fresh 判定与原因，供调用方写诊断日志。
 * @param {object|undefined} input - agent 或 session。
 * @returns {{ok: boolean, reason?: string}} 判定结果。
 */
export function freshVerdict(input) {
  const session = sessionOf(input);
  if (session === undefined) return { ok: false, reason: "no-session" };

  const header = session.header;
  if (header === null || typeof header !== "object") return { ok: false, reason: "no-header" };

  // 子代理：origin 是官方分类；parentSession 是 fork/子会话的血缘字段。
  if (header.origin === "subagent") return { ok: false, reason: "subagent" };
  if (header.parentSession !== undefined) return { ok: false, reason: "child-session" };

  // fork / 带继承历史的子会话：header 明确标记。
  if (header.isSeeded === true) return { ok: false, reason: "seeded" };

  // 已经跑过轮次：不是全新会话。
  //
  // 判据是「日志里有没有 turn/start」，**不是**「日志是否为空」。
  // 原先照抄官方
  // `dsh-tool-subagent/lib/model-selection-settings.js:96` 的
  // `firstLiveSeq === 0 && eventAt(0)?.type !== "session/end-seed"`，
  // 那个判据是给子代理选模型用的保守口径，而 Web 新建空白会话走
  // `agents.resume()`（`dsh-api-session-controller/src/agent.ts:367`），
  // 恢复出来的会话日志里已有一条 `session/end-seed`（data 为 `{}`，
  // 由 `dsh-session/src/index.ts:731` 补的恢复边界标记），`firstLiveSeq`
  // 已经是 1——照抄会把 Web 新建会话误判成「有历史」，于是**模型池在
  // Web 上从来没分配过模型**。
  //
  // 那条 `session/end-seed` 不带 `inherited: true`，标记的是恢复/重放的
  // 生命周期边界，不是继承来的历史内容（带 `inherited: true` 才是 fork
  // 子会话的继承切点，见 `dsh-session/src/types.ts:413-435`）。
  //
  // 真正区分「全新」与「旧会话」的是有没有 turn——官方
  // `dsh-api-session-controller` 的 `isBlank()`（`src/agent.ts:417`）
  // 用 `ctx.agents.turnBoundaryOf(session)`：
  // `openTurnStartSeq === null && lastTurn === 0`。
  if (liveEventsOf(session).some((event) => event?.type === "turn/start")) {
    return { ok: false, reason: "ran-turn" };
  }

  return { ok: true };
}

/**
 * 布尔便捷入口。
 * @param {object|undefined} input - agent 或 session。
 * @returns {boolean} 是否是需要分配模型的新建主会话。
 */
export function isFreshMainSession(input) {
  return freshVerdict(input).ok;
}
