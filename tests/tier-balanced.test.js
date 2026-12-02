// tier-balanced（同级均衡）测试：纯函数分组 + SessionPool 实际分配序列。
// 对应设计稿第 7 节 1-8 条，另补字段贯通与组权重不降档两条。
import test from "node:test";
import assert from "node:assert/strict";

import { buildPool, signatureOf } from "../lib/config.js";
import { SessionPool } from "../lib/pool.js";
import {
  groupByPeerGroup,
  groupWeightOf,
  peerGroupOf,
  selectTierBalanced,
} from "../lib/strategy.js";

/**
 * 造一个纯函数候选。
 * @param {object} over - 覆盖字段。
 * @returns {object} 候选。
 */
function candidate(over = {}) {
  return {
    index: 0,
    provider: "p",
    model: "m",
    weight: 1,
    peerGroup: 0,
    maxConcurrent: 3,
    running: 0,
    pending: 0,
    assigned: 0,
    ...over,
  };
}

/**
 * 依次分配 count 次，返回模型序列；全满记 undefined。
 * @param {SessionPool} pool - 池。
 * @param {number} count - 分配次数。
 * @returns {Array<string|undefined>} 序列。
 */
function sequenceOf(pool, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(pool.allocate(`s${i}`)?.model);
  }
  return out;
}

test("同级均衡：同组两候选轮转 A B A B", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", weight: 1, peerGroup: 1, maxConcurrent: 10 },
      { provider: "p", model: "B", weight: 1, peerGroup: 1, maxConcurrent: 10 },
    ],
    "tier-balanced",
  );
  assert.deepEqual(sequenceOf(pool, 4), ["A", "B", "A", "B"]);
  assert.deepEqual(pool.snapshot().map((entry) => entry.assigned), [2, 2]);
});

test("同级均衡：同组三候选轮转 A B C A B C", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", weight: 1, peerGroup: 1, maxConcurrent: 10 },
      { provider: "p", model: "B", weight: 1, peerGroup: 1, maxConcurrent: 10 },
      { provider: "p", model: "C", weight: 1, peerGroup: 1, maxConcurrent: 10 },
    ],
    "tier-balanced",
  );
  assert.deepEqual(sequenceOf(pool, 6), ["A", "B", "C", "A", "B", "C"]);
  assert.deepEqual(pool.snapshot().map((entry) => entry.assigned), [2, 2, 2]);
});

test("同级均衡：高优先级组全满后降级，低优先级组内部仍轮转", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", weight: 9, peerGroup: 1, maxConcurrent: 1 },
      { provider: "p", model: "B", weight: 9, peerGroup: 1, maxConcurrent: 1 },
      { provider: "p", model: "C", weight: 1, peerGroup: 2, maxConcurrent: 10 },
      { provider: "p", model: "D", weight: 1, peerGroup: 2, maxConcurrent: 10 },
    ],
    "tier-balanced",
  );
  // A、B 各自 maxConcurrent=1，各派一次后组 1 全满；随后 C、D 轮转，第 5 次回到 C。
  assert.deepEqual(sequenceOf(pool, 5), ["A", "B", "C", "D", "C"]);
});

test("同级均衡：组权重 = 组内 weight 最大值，不是首成员或平均值", () => {
  const groups = groupByPeerGroup([
    candidate({ index: 0, model: "low-weight-member", peerGroup: 1, weight: 1 }),
    candidate({ index: 1, model: "high-weight-member", peerGroup: 1, weight: 6 }),
    candidate({ index: 2, model: "middle-group", peerGroup: 2, weight: 5 }),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groupWeightOf(groups[0]), 6, "组权重取组内最大值");

  // 组 1 的最大权重 6 > 组 2 的 5：即使组 1 首个成员 weight 只有 1，
  // 首次派发也必须落在组 1 内 index 最小的成员上。
  const picked = selectTierBalanced([
    candidate({ index: 0, model: "low-weight-member", peerGroup: 1, weight: 1 }),
    candidate({ index: 1, model: "high-weight-member", peerGroup: 1, weight: 6 }),
    candidate({ index: 2, model: "middle-group", peerGroup: 2, weight: 5 }),
  ]);
  assert.equal(picked.model, "low-weight-member");
});

test("同级均衡：组权重由全量成员决定，高权重成员满额后组不降档", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", weight: 9, peerGroup: 1, maxConcurrent: 1 },
      { provider: "p", model: "B", weight: 1, peerGroup: 1, maxConcurrent: 1 },
      { provider: "p", model: "C", weight: 5, peerGroup: 2, maxConcurrent: 10 },
    ],
    "tier-balanced",
  );
  // A 满额后若改成只按「尚有余量的 B」算组权重，组 1 会降到 1，C 立刻插队。
  // 正确行为是组权重始终为 max(9, 1) = 9，B 仍先于 C。
  assert.deepEqual(sequenceOf(pool, 3), ["A", "B", "C"]);
});

test("同级均衡：peerGroup 全 0 时与 strict-priority 序列完全相同", () => {
  const entries = [
    { provider: "p", model: "A", weight: 5, peerGroup: 0, maxConcurrent: 2 },
    { provider: "p", model: "B", weight: 1, peerGroup: 0, maxConcurrent: 1 },
    { provider: "p", model: "C", weight: 5, peerGroup: 0, maxConcurrent: 1 },
  ];
  const tierBalanced = new SessionPool(entries, "tier-balanced");
  const strictPriority = new SessionPool(entries, "strict-priority");
  const tierSequence = sequenceOf(tierBalanced, 5);
  const strictSequence = sequenceOf(strictPriority, 5);

  assert.deepEqual(tierSequence, ["A", "A", "C", "B", undefined]);
  assert.deepEqual(tierSequence, strictSequence, "零行为变化防线：两条序列必须逐项一致");
});

test("同级均衡：assigned 并列时按 index 升序，首次派发不随机打散", () => {
  const first = selectTierBalanced([
    candidate({ index: 2, model: "c", peerGroup: 1 }),
    candidate({ index: 1, model: "b", peerGroup: 1 }),
    candidate({ index: 0, model: "a", peerGroup: 1 }),
  ]);
  assert.equal(first.model, "a", "assigned 全 0 时落到组内 index 最小者");

  const next = selectTierBalanced([
    candidate({ index: 2, model: "c", peerGroup: 1, assigned: 1 }),
    candidate({ index: 1, model: "b", peerGroup: 1, assigned: 1 }),
    candidate({ index: 0, model: "a", peerGroup: 1, assigned: 2 }),
  ]);
  assert.equal(next.model, "b", "assigned 并列时 index 小的先");
});

test("同级均衡：全满返回 undefined 且不改动任何计数", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", peerGroup: 1, maxConcurrent: 1 },
      { provider: "p", model: "B", peerGroup: 1, maxConcurrent: 1 },
    ],
    "tier-balanced",
  );
  assert.equal(pool.allocate("s1")?.model, "A");
  assert.equal(pool.allocate("s2")?.model, "B");

  const before = pool.snapshot();
  assert.equal(pool.allocate("s3"), undefined);
  assert.deepEqual(pool.snapshot(), before);
  assert.deepEqual(before.map((entry) => entry.assigned), [1, 1]);
});

test("同级均衡：组权重并列时按组内 min index 升序", () => {
  // 数组第一个是组 2（min index 3），但组 1 的 min index 1 更小，必须先选组 1。
  const picked = selectTierBalanced([
    candidate({ index: 3, model: "late-group", peerGroup: 2, weight: 5 }),
    candidate({ index: 1, model: "early-group", peerGroup: 1, weight: 5 }),
    candidate({ index: 4, model: "early-group-peer", peerGroup: 1, weight: 5 }),
  ]);
  assert.equal(picked.model, "early-group");
});

test("同级均衡：组内均衡不看 weight，成员 weight 不同也照常轮转", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", weight: 9, peerGroup: 1, maxConcurrent: 10 },
      { provider: "p", model: "B", weight: 1, peerGroup: 1, maxConcurrent: 10 },
    ],
    "tier-balanced",
  );
  assert.deepEqual(sequenceOf(pool, 4), ["A", "B", "A", "B"]);
});

test("peerGroupOf 归一：缺省/负数/非法/小数一律按 0（与子池同口径）", () => {
  assert.equal(peerGroupOf(candidate()), 0);
  assert.equal(peerGroupOf(candidate({ peerGroup: -1 })), 0);
  assert.equal(peerGroupOf(candidate({ peerGroup: "2" })), 0);
  assert.equal(peerGroupOf(candidate({ peerGroup: Number.NaN })), 0);
  // 小数不向下取整：2.9 若被 floor 成 2，就会和真正的 2 号组混成同级，
  // 那是分配语义错误而非取整便利。两池同口径，一律归 0（独占一组）。
  assert.equal(peerGroupOf(candidate({ peerGroup: 2.9 })), 0);
  assert.equal(peerGroupOf(candidate({ peerGroup: 7 })), 7);
});

test("groupByPeerGroup：0 各自独占一组，正数同值合并", () => {
  const groups = groupByPeerGroup([
    candidate({ index: 0, model: "a", peerGroup: 0 }),
    candidate({ index: 1, model: "b", peerGroup: 0 }),
    candidate({ index: 2, model: "c", peerGroup: 3 }),
    candidate({ index: 3, model: "d", peerGroup: 3 }),
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((group) => group.map((member) => member.model)),
    [["a"], ["b"], ["c", "d"]],
  );
});

test("SessionPool 暴露 peerGroup：snapshot 与 countsOf 都带出，缺省为 0", () => {
  const pool = new SessionPool(
    [
      { provider: "p", model: "A", peerGroup: 2 },
      { provider: "p", model: "B" },
    ],
    "tier-balanced",
  );
  assert.deepEqual(pool.snapshot().map((entry) => entry.peerGroup), [2, 0]);
  assert.equal(pool.countsOf({ provider: "p", model: "A" }).peerGroup, 2);
  assert.equal(pool.countsOf({ provider: "p", model: "B" }).peerGroup, 0);
});

test("signatureOf 包含 peerGroup：只改同级组也会产生不同指纹", () => {
  const changed = { enabled: true, pools: [{ provider: "p", model: "m", peerGroup: 2 }] };
  const base = { enabled: true, pools: [{ provider: "p", model: "m", peerGroup: 1 }] };
  assert.notEqual(signatureOf(base), signatureOf(changed));
  assert.equal(
    signatureOf({ enabled: true, pools: [{ provider: "p", model: "m" }] }),
    signatureOf({ enabled: true, pools: [{ provider: "p", model: "m", peerGroup: 0 }] }),
    "缺省与显式 0 必须同指纹",
  );
});

test("配置链路：buildPool 把 strategy 与 peerGroup 传进运行池", () => {
  const pool = buildPool({
    enabled: true,
    strategy: "tier-balanced",
    pools: [
      { provider: "p", model: "A", peerGroup: 2, maxConcurrent: 10 },
      { provider: "p", model: "B", peerGroup: 2, maxConcurrent: 10 },
    ],
  });
  assert.equal(pool.strategy, "tier-balanced");
  assert.deepEqual(pool.snapshot().map((entry) => entry.peerGroup), [2, 2]);
  assert.deepEqual(
    [pool.allocate("s1")?.model, pool.allocate("s2")?.model, pool.allocate("s3")?.model],
    ["A", "B", "A"],
  );
});
