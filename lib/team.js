/**
 * 「新会话默认启用智能体协作」的判定与落库。
 *
 * 术语对齐：DSH 内置的智能体协作功能叫 **Agent Teams**（中文 UI 文案
 * 「智能体团队协作」/「启用智能体团队协作」），本插件的配置项按 Leo 的
 * 口径叫「新会话启用智能体协作」，二者指的是同一个东西：
 * `dsh-agent-team` 的 `team/mode` 事件 + `dsh-tool-agent-team` 的
 * `team_task_*` 工具族。
 *
 * 为什么不在 `dsh-agent-team` 自带的 `defaultEnabled` 上做：
 * - 它是 Host 侧插件配置（`cordis.patch.yml` 里 `agent-team.config.defaultEnabled`），
 *   不在 Web 设置页里，用户改不了；
 * - 它的判定条件写死在插件内部：`source !== 'startup'` 就跳过，
 *   而 Web 新建空白会话走的是 `agents.resume()`（`source === 'resume'`），
 *   所以内置的 `defaultEnabled` 在 Web 场景**根本不生效**。
 *
 * 本模块的落库路径与 `dsh-agent-team` 内部一致：
 * `root.session.append('team/mode', { enabled })` + `ctx.sessions.flush(session)`。
 * 直接写事件而不是调 `agentTeams.setEnabled()`，是因为后者是 `@Remote`
 * 装饰的公开方法，宿主侧直接调用它会在没有 Typert 调用上下文时抛错
 * （`ctx.invocation` 的访问器在 Remote 之外读作 undefined）。
 * 事件是投影的权威来源：`teamProjectionDefinition` 直接折叠
 * `team/mode` 事件得到 `enabled`，`TeamService.isEnabled()` 读的就是它。
 *
 * @module dsh-main-model-pool/team
 */

/** 队协作模式的 Session 事件类型。 */
export const TEAM_MODE_EVENT = "team/mode";

/**
 * 读一个 Session 上已记录的 team 模式。
 *
 * 没有 `team/mode` 事件时返回 undefined（= 从未显式选择过），
 * 与 `dsh-agent-team` 的 `TeamState.enabled` 语义一致。
 * @param {object|undefined} session - Session。
 * @returns {boolean|undefined} 已保存的启用状态。
 */
export function recordedTeamMode(session) {
  if (session === null || typeof session !== "object") return undefined;
  const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents(0) : undefined;
  if (!Array.isArray(events)) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== TEAM_MODE_EVENT) continue;
    const enabled = event?.data?.enabled;
    if (typeof enabled === "boolean") return enabled;
  }
  return undefined;
}

/**
 * 是否是 cosmokit 的 volatile 引用。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否带 `get()`。
 */
function isVolatileRef(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function";
}

/**
 * 读「新会话默认启用协作」开关。
 *
 * 配置项带字段级 `.volatile()`，cordis 传给 `apply` 的是引用对象，
 * 必须解包后才能拿到真值；两种形态（字段级引用 / 整份 `config.get()`）
 * 都兼容。
 * @param {unknown} config - `apply` 收到的第二参数。
 * @returns {boolean} 开关是否打开。
 */
export function readTeamFlag(config) {
  if (config === null || config === undefined || typeof config !== "object") return false;
  const whole = isVolatileRef(config) ? config.get() : config;
  if (whole === null || typeof whole !== "object") return false;
  const raw = whole.teamOnNewSession;
  const value = isVolatileRef(raw) ? raw.get() : raw;
  return value === true;
}

/**
 * 判定「这个 agent 是不是一个值得默认打开协作的新建主会话」。
 *
 * 判定口径（2026-12-02 修正）：
 * 1. 有 session 且有 header；
 * 2. 不是子代理（`header.origin === 'subagent'`）也不是子会话
 *    （`header.parentSession` 存在）；
 * 3. 不是 fork / 带继承历史的子会话（`header.isSeeded === true`）；
 * 4. **没跑过轮次**——判据是会话日志里没有 `turn/start`，不是「日志为空」；
 * 5. 会话里还没有任何 `team/mode` 记录——已显式选过就不要覆盖。
 *
 * 第 4 条是这次踩坑的核心。原先照抄官方
 * `dsh-tool-subagent/model-selection-settings.js:96` 的判据
 * （`firstLiveSeq === 0 && eventAt(0)?.type !== 'session/end-seed'`），
 * 那个判据是给**子代理选模型**用的保守口径：Web 新建空白会话走
 * `agents.resume()`（`dsh-api-session-controller/src/agent.ts:367`），
 * 恢复出来的会话日志里已有一条 `session/end-seed`（data 为 `{}`，
 * 由 `dsh-session/src/index.ts:731` 补的恢复边界标记），
 * 于是 `firstLiveSeq === 1`，照抄就会被误判成「有历史」。
 *
 * 但那条 `session/end-seed` **不带 `inherited: true`**——它标记的是
 * 「恢复/重放的生命周期边界」，不是继承来的历史内容。
 * `session/end-seed` 带 `inherited: true` 才是 fork 子会话的继承切点
 * （见 `dsh-session/src/types.ts:413-435` 的语义注释）。
 *
 * 真正区分「全新会话」与「跑过轮次的旧会话」的判据是
 * 「有没有 turn」——官方 `dsh-api-session-controller` 的 `isBlank()`
 * （`src/agent.ts:417`）用的就是
 * `ctx.agents.turnBoundaryOf(session)`：`openTurnStartSeq === null && lastTurn === 0`。
 * 这里用等价的「日志里没有 `turn/start`」，不依赖 agents 服务的投影句柄。
 *
 * @param {object|undefined} agent - agent 或 session。
 * @returns {{ok: boolean, reason?: string}} 判定结果与原因。
 */
export function teamDefaultVerdict(agent) {
  const session = resolveSession(agent);
  if (session === undefined) return { ok: false, reason: "no-session" };

  const header = session.header;
  if (header === null || typeof header !== "object") return { ok: false, reason: "no-header" };

  if (header.origin === "subagent") return { ok: false, reason: "subagent" };
  if (header.parentSession !== undefined) return { ok: false, reason: "child-session" };
  if (header.isSeeded === true) return { ok: false, reason: "seeded" };

  // 跑过轮次 = 不是全新会话。
  if (hasTurnStarted(session)) return { ok: false, reason: "ran-turn" };

  const recorded = recordedTeamMode(session);
  if (recorded !== undefined) return { ok: false, reason: "already-selected" };

  return { ok: true };
}

/**
 * 会话日志里是否出现过 `turn/start`。
 *
 * 用日志事件判定而不是 `firstLiveSeq`：恢复出来的空会话日志里有一条
 * `session/end-seed`（恢复边界标记），`firstLiveSeq` 却是 1。
 * @param {object} session - Session。
 * @returns {boolean} 是否跑过轮次。
 */
function hasTurnStarted(session) {
  let events;
  try {
    events = typeof session.snapshotEvents === "function" ? session.snapshotEvents(0) : undefined;
  } catch {
    return false;
  }
  if (!Array.isArray(events)) return false;
  return events.some((event) => event?.type === "turn/start");
}

/**
 * 兼容传入 agent 或 session，取出 session。
 * @param {object|undefined} input - agent 或 session。
 * @returns {object|undefined} session。
 */
function resolveSession(input) {
  if (input === null || typeof input !== "object") return undefined;
  if (input.session !== undefined && input.session !== null) return input.session;
  return input;
}

/**
 * 把协作模式写进会话日志并落盘。
 *
 * 与 `TeamService.setEnabled` 的语义一致：
 * - 只有当已记录值与目标值不同才 append，避免重复事件；
 * - append 后必须 flush，否则「可见但未持久化」。
 *
 * @param {object} ctx - cordis 插件上下文（需要 `sessions` 服务）。
 * @param {object} agent - 目标根 agent。
 * @param {boolean} enabled - 目标状态。
 * @returns {Promise<boolean>} 是否真的写了事件。
 */
export async function applyTeamMode(ctx, agent, enabled) {
  const session = resolveSession(agent);
  if (session === undefined) return false;
  if (recordedTeamMode(session) === enabled) return false;
  if (typeof session.append !== "function") return false;

  session.append(TEAM_MODE_EVENT, { enabled });

  const sessions = ctx?.sessions;
  if (sessions !== undefined && typeof sessions.flush === "function") {
    await sessions.flush(session);
  }
  return true;
}
