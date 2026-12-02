/**
 * 候选选择策略。
 *
 * 三种策略并存，由配置里的 `strategy` 切换：
 * 1. `strict-priority`（默认，严格主备）：按 `weight` 从大到小排序，`weight`
 *    相同按配置数组顺序（`index` 升序），取第一个「还有余量」的候选；
 * 2. `balanced`（均衡分配）：先按余量过滤掉已满的候选，再在剩下的里取
 *    `assigned`（累计指派次数）最小的；`assigned` 相同按 `index` 升序；
 * 3. `tier-balanced`（同级均衡）：先按 `peerGroup` 分组（0 各自独占一组），
 *    组间按「组权重降序、组内 min index 升序」排序，再在每个组内按
 *    `assigned` 最小、同次数 `index` 最小选一个；组全满则降级到下一组，
 *    下一组内部同样轮转。
 *
 * 为什么均衡策略必须用 `assigned` 而不是当前占用：当前占用会随着轮次结束
 * 回落，只看占用会让「刚结束一轮的候选」立刻又被选中，长期并不均衡。
 * 同理，全部候选都没被指派过时（`assigned` 全 0）必须按 `index` 取第一个，
 * 否则同一批并发创建会随机打散，用户看到的首个模型不可预期。
 *
 * 同级均衡的层级为什么仍由 `weight` 承担：需求是「优先级同级之间均衡」，
 * `weight` 表达的是组与组之间的优先级，不能降格成组内均衡的依据；
 * 组内只认 `assigned`，同组成员 weight 不同也不影响轮转。
 *
 * 余量 = `maxConcurrent` - `running` - `pending`。
 * `pending` 是「已分配但首轮还没开跑」的乐观占位，正是它挡住了
 * 「三个会话同时创建时池看起来是空的」这种超发。
 *
 * 本文件是纯函数，不依赖 cordis 运行时，便于单测。
 *
 * @module dsh-main-model-pool/strategy
 */

/** 可选策略名；顺序即设置页下拉顺序。 */
export const STRATEGIES = ["strict-priority", "balanced", "tier-balanced"];

/** 默认策略：保持历史行为，未配置时等同严格主备。 */
export const DEFAULT_STRATEGY = "strict-priority";

/** 历史别名，日志与旧调用方仍可用。 */
export const STRATEGY = DEFAULT_STRATEGY;

/** 默认单候选并发上限。 */
export const DEFAULT_MAX_CONCURRENT = 3;

/** 默认权重。 */
export const DEFAULT_WEIGHT = 1;

/**
 * 策略名归一到已知值；未知/缺省/非字符串一律回落严格主备。
 * @param {unknown} value - 原始策略名。
 * @returns {"strict-priority"|"balanced"|"tier-balanced"} 可用策略。
 */
export function normalizeStrategy(value) {
  return STRATEGIES.includes(value) ? value : DEFAULT_STRATEGY;
}

/**
 * 权重归一到大于 0 的有限数；缺省/非法一律回落 1。
 * @param {unknown} value - 原始权重。
 * @returns {number} 可用权重。
 */
export function normalizeWeight(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_WEIGHT;
}

/**
 * 并发上限归一到大于等于 1 的整数；缺省/非法一律回落 3。
 * @param {unknown} value - 原始上限。
 * @returns {number} 可用上限。
 */
export function normalizeMaxConcurrent(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return DEFAULT_MAX_CONCURRENT;
  }
  return Math.floor(value);
}

/**
 * 候选当前已占用的名额数。
 * @param {object} candidate - 候选。
 * @returns {number} `running + pending`。
 */
export function occupiedOf(candidate) {
  const running = typeof candidate?.running === "number" ? candidate.running : 0;
  const pending = typeof candidate?.pending === "number" ? candidate.pending : 0;
  return Math.max(0, running) + Math.max(0, pending);
}

/**
 * 候选剩余可分配名额。
 * @param {object} candidate - 候选。
 * @returns {number} 余量，可能为 0。
 */
export function availableOf(candidate) {
  return normalizeMaxConcurrent(candidate?.maxConcurrent) - occupiedOf(candidate);
}

/**
 * 候选是否还有余量。
 * @param {object} candidate - 候选。
 * @returns {boolean} 是否可分配。
 */
export function isAvailable(candidate) {
  return availableOf(candidate) > 0;
}

/**
 * 候选的累计指派次数；缺省/非法按 0 处理。
 * @param {object} candidate - 候选。
 * @returns {number} 非负整数。
 */
export function assignedOf(candidate) {
  const assigned = candidate?.assigned;
  return typeof assigned === "number" && Number.isFinite(assigned) && assigned > 0
    ? Math.floor(assigned)
    : 0;
}

/**
 * 候选的同级组；缺省/非法一律按 0（0 表示独占一组）。
 *
 * 只认非负整数（与子池 `lib/strategy.js` 的 `peerGroupOf` 同一口径）：
 * 小数一律归 0，不做向下取整——取整会把 2.9 并进 2 号组，让两个本不同级
 * 的候选变同级，属于分配语义错误。
 * @param {object} candidate - 候选。
 * @returns {number} 非负整数。
 */
export function peerGroupOf(candidate) {
  const group = candidate?.peerGroup;
  // 只认非负整数：小数向下取整会把 2.9 悄悄并进 2 号组，让两个本不同级的
  // 候选变成同级——这是分配语义错误，不是取整便利。schema 层已用 `.step(1)`
  // 拦住小数，这里再兜一次，保证纯函数单独调用也不会产生错组。
  return typeof group === "number" && Number.isInteger(group) && group >= 0 ? group : 0;
}

/**
 * 候选的配置数组序号；仅用于稳定 tiebreak。
 * @param {object} candidate - 候选。
 * @returns {number} 序号。
 */
function indexOf(candidate) {
  return Number.isInteger(candidate?.index) ? candidate.index : 0;
}

/**
 * 按「权重降序、同权重按配置顺序」排序，返回新数组，不改原数组。
 * @param {Array<object>} candidates - 候选列表。
 * @returns {Array<object>} 排好序的副本。
 */
export function orderCandidates(candidates) {
  return [...candidates].sort((left, right) => {
    const diff = normalizeWeight(right?.weight) - normalizeWeight(left?.weight);
    if (diff !== 0) return diff;
    return indexOf(left) - indexOf(right);
  });
}

/**
 * 按 `peerGroup` 分组。
 *
 * `peerGroup === 0` 的候选各自独占一组；组键用 `Symbol`，与正数组的
 * 数字键类型不同，永远不会相撞。设计稿明确要求「同级」只看 `peerGroup`
 * 相等，与 weight 无关，所以这里不读 weight。
 * @param {Array<object>} candidates - 候选列表。
 * @returns {Array<Array<object>>} 组列表；组内保持入参顺序。
 */
export function groupByPeerGroup(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const groups = new Map();
  for (const candidate of candidates) {
    const peerGroup = peerGroupOf(candidate);
    // 0 是「独占一组」：用 Symbol 保证每个 0 候选拿到独立键。
    const key = peerGroup > 0 ? peerGroup : Symbol("solo");
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [candidate]);
    else members.push(candidate);
  }
  return [...groups.values()];
}

/**
 * 组权重 = 组内全体成员 weight 的最大值。
 *
 * 必须由全量成员决定，不能先剔除满额成员再算：否则某成员占满后
 * 组权重可能掉档，层级会在运行中漂移。
 * @param {Array<object>} group - 同一 `peerGroup` 的成员。
 * @returns {number} 组权重。
 */
export function groupWeightOf(group) {
  let weight = 0;
  for (const member of group) {
    weight = Math.max(weight, normalizeWeight(member?.weight));
  }
  return weight;
}

/**
 * 组内最小配置序；组间并列时的稳定 tiebreak。
 * @param {Array<object>} group - 同一 `peerGroup` 的成员。
 * @returns {number} 最小 index。
 */
function minIndexOf(group) {
  let min = Number.POSITIVE_INFINITY;
  for (const member of group) {
    min = Math.min(min, indexOf(member));
  }
  return min;
}

/**
 * 组间排序：组权重降序，并列按组内 min index 升序；不改原数组。
 * @param {Array<Array<object>>} groups - 分组结果。
 * @returns {Array<Array<object>>} 排好序的副本。
 */
export function orderPeerGroups(groups) {
  return [...groups].sort((left, right) => {
    const diff = groupWeightOf(right) - groupWeightOf(left);
    if (diff !== 0) return diff;
    return minIndexOf(left) - minIndexOf(right);
  });
}

/**
 * 严格主备的实体实现：排序后取第一个有余量的候选；全满返回 undefined。
 * @param {Array<object>} candidates - 候选列表。
 * @returns {object|undefined} 选中的候选；无余量时 undefined。
 */
function selectStrictPriorityCore(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
  return orderCandidates(candidates).find(isAvailable);
}

/**
 * 均衡分配：只在有余量的候选里挑 `assigned` 最小的。
 *
 * 同次数按 `index` 升序做稳定 tiebreak；全部为 0 时自然落到第一个候选。
 * 全满返回 undefined，不改任何计数（纯函数）。
 * @param {Array<object>} candidates - 候选列表，每项含
 *   `{index, provider, model, weight, maxConcurrent, running, pending, assigned}`。
 * @returns {object|undefined} 选中的候选；全满时 undefined。
 */
export function selectBalanced(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
  let best;
  for (const candidate of candidates) {
    if (!isAvailable(candidate)) continue;
    if (best === undefined) {
      best = candidate;
      continue;
    }
    const diff = assignedOf(candidate) - assignedOf(best);
    if (diff < 0) {
      best = candidate;
      continue;
    }
    if (diff === 0 && indexOf(candidate) < indexOf(best)) best = candidate;
  }
  return best;
}

/**
 * 同级均衡：先分组，组间按组权重定层级，组内按 `assigned` 轮转。
 *
 * 关键点（逐字对应设计稿第 2 节）：
 * - 先分组、再在组内按余量过滤；组权重始终由全量成员决定；
 * - 组内 `assigned` 最小者胜，并列按 `index` 升序；
 * - 某组全满则降级到下一组，下一组内部同样轮转；
 * - 所有组都没有余量时返回 undefined，不改任何计数（纯函数）。
 * @param {Array<object>} candidates - 候选列表，每项含
 *   `{index, provider, model, weight, peerGroup, maxConcurrent, running, pending, assigned}`。
 * @returns {object|undefined} 选中的候选；全满时 undefined。
 */
export function selectTierBalanced(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
  const ordered = orderPeerGroups(groupByPeerGroup(candidates));
  for (const group of ordered) {
    // 组内只在「当前有余量」的成员里挑 assigned 最小的；同次数按 index 升序。
    let best;
    for (const candidate of group) {
      if (!isAvailable(candidate)) continue;
      if (best === undefined) {
        best = candidate;
        continue;
      }
      const diff = assignedOf(candidate) - assignedOf(best);
      if (diff < 0) {
        best = candidate;
        continue;
      }
      if (diff === 0 && indexOf(candidate) < indexOf(best)) best = candidate;
    }
    if (best !== undefined) return best;
  }
  return undefined;
}

/**
 * 按策略选择候选。
 *
 * 未知/缺省策略回落 `strict-priority`，保证老配置与旧调用方行为不变。
 * @param {Array<object>} candidates - 候选列表，每项含
 *   `{index, provider, model, weight, peerGroup, maxConcurrent, running, pending, assigned}`。
 * @param {string} [strategy] - 策略名，见 {@link STRATEGIES}。
 * @returns {object|undefined} 选中的候选；无余量时 undefined。
 */
export function selectCandidate(candidates, strategy) {
  const normalized = normalizeStrategy(strategy);
  if (normalized === "balanced") return selectBalanced(candidates);
  if (normalized === "tier-balanced") return selectTierBalanced(candidates);
  return selectStrictPriorityCore(candidates);
}

/**
 * 历史别名：与 `selectCandidate` 保持同一函数对象。
 * 不传策略时 `selectCandidate` 的行为就是严格主备，故二者可互换；
 * 显式传策略时仍按策略分派。
 */
export const selectStrictPriority = selectCandidate;
