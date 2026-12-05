# dsh-main-model-pool

主会话模型池：新建会话时按「严格主备」「均衡分配」或「同级均衡」从候选模型池里挑一个模型，每个候选独立设并发上限；池内全满就回退全局默认模型。

与 [dsh-subagent-model-pool](../dsh-subagent-model-pool) 的分工：那个管子代理，这个管**你亲手开的会话**。两者独立配置、独立计数，互不干涉。

## 行为语义

- **只在新建会话时选一次**。选中即锁定，会话中途不换模型——换一次就是全量重算前缀、KV 缓存全丢。
- **三种策略，可切换**（配置项 `strategy`）：
  - `strict-priority`（默认，严格主备）：按 `weight` 从大到小，高优先级候选没占满自己的 `maxConcurrent` 时绝不轮到低优先级。`weight` 相同按配置数组顺序。
  - `balanced`（均衡分配）：先剔除已占满的候选，再在剩下里挑累计指派次数（`assigned`）最少的；次数相同按配置数组顺序。首次派发全为 0 时落到第一个候选。`weight` 在该策略下不参与选择，但配置值保留。
  - `tier-balanced`（同级均衡）：`peerGroup` 相同的候选互为同级（`0` 表示独占一组，默认）。组间按「组权重 = 组内最大 `weight`」降序、并列按组内最小配置序；组内按 `assigned` 最少者轮转，同次数按配置顺序。高优先级组全满才降级到下一组，下一组内部仍轮转。`peerGroup` 全为 0 时与严格主备序列完全一致。
- **并发按「轮正在跑」计**。分配瞬间乐观占位（防三个会话同时创建时都以为池是空的），`turn/start` 转为 running，`turn/end` 释放。
- **全满回退**：所有候选都占满时不改模型，链路落到设置里的全局默认模型（`agent-default-model`），且不计任何占用。
- **不探测候选**。不做真实请求探测，选中的候选如果不通，错误会在首轮请求时暴露，交给 DSH 自己的重试与错误链路。
- **不管三类**：子代理、fork 出来的会话、已经跑过轮次的会话（resume / 冷恢复）。
- **「全新会话」的判据是「没跑过轮次」，不是「事件日志为空」**。Web 里「新建会话」在空白会话场景走 `agents.resume()`，恢复出来的会话日志里已有一条 `session/end-seed`（恢复边界标记，不带 `inherited: true`，不是继承历史），日志长度已经不是 0——所以判「全新」要看有没有 `turn/start`，不能照抄子代理选模型用的 `firstLiveSeq === 0` 那套保守口径。

## 候选模型目录自动刷新（v0.4.0）

设置页的「候选模型」列表**订阅 Host 侧的模型输入变化事件**，收到即静默刷新，不用手动点「重试」或重开设置页：

| 事件 | 触发时机 |
|---|---|
| `llm/models-updated` | 某个 provider 的模型列表变了 |
| `llm/adapters-updated` | adapter 注册或注销、provider 增删 |
| `settings/document-updated` | 任意设置文档提交 |
| `credentials/record-updated` / `credentials/reference-updated` | 凭据变更 |
| `connection/reset` | 连接换代（Host 重启或重连） |

行为约定：

- **刷新期间保留上一份目录**，列表不闪空；只有首屏从未拿到过目录时才显示「正在读取模型目录…」。
- **刷新失败保留旧目录**，状态标错并给出「重试」入口；不会把已有的候选清掉。
- **`connection/reset` 会清空目录缓存并重拉**，但**不动用户未保存的草稿**。
- **请求带世代号**：事件连发时多个目录请求会同时在飞，旧响应后到会被丢弃，不会覆盖新目录。
- **订阅不可用时降级**：宿主没有事件转发能力时自动退化为「只有手动重试」，设置页照常可用。
- 新模型自动进候选列表；已配置但下线的候选自动移到「已不在模型目录中」分组（那一组本来就是为删除它们准备的）。

## 新会话默认启用智能体协作

配置项 `teamOnNewSession`（默认 `false`）。开启后，**新建的主会话默认打开 DSH 内置的智能体协作（Agent Teams）**——共享任务板 + `team_task_*` 工具族。

- 与 `enabled`（模型池总开关）**完全独立**：模型池停了协作照开，反之亦然。
- 落库方式与会话日志里显式切换开关写的是同一条事件（`team/mode`），所以 Web 界面里的「启用智能体团队协作」开关会同步显示为已开启。
- 只对**全新**的主会话生效：子代理、子会话、fork / 带 seed、跑过轮次的会话一律不动。
- 已经在会话里显式选过协作（无论开或关）的，不会被覆盖。
- 判定与写入都在 `agent/created` 里同步完成，`ctx.serial` 会 await，所以首轮 step preparation 之前协作开关已经落库——`team_task_*` 工具的可用性与 `team:policy` 提示段在首轮就生效。

## 配置

```yaml
- id: main-model-pool
  name: dsh-main-model-pool
  config:
    enabled: true
    strategy: tier-balanced   # 或 strict-priority / balanced
    pools:
      - provider: c2a
        model: paid
        maxConcurrent: 3
        weight: 8
        peerGroup: 1          # 同级组：相同值的候选之间均衡分派
      - provider: c2a
        model: free
        maxConcurrent: 3
        weight: 8
        peerGroup: 1
      - provider: c2a
        model: backup
        maxConcurrent: 3
        weight: 2
        peerGroup: 0          # 0 表示独占一组，不与其他候选同级
    teamOnNewSession: true   # 新会话默认启用智能体协作
```

也可以在「设置 → 主会话模型池」里交互式勾选候选：候选来自 `llm` 的实时模型目录，按 provider 分组；勾选后单独设并发、优先级与同级组。页面顶部的「分配策略」下拉可切换三种策略。置灰规则按策略分别判：严格主备下「同级组」置灰、均衡分配下「优先级」与「同级组」都置灰、同级均衡下两者都可编辑；置灰只影响编辑，值始终保留。切换策略或修改同级组都会改变配置指纹，下次新建会话前自动换池，无需重启。

分隔线下方是「**新会话启用智能体协作**」开关（独立于模型池总开关），打开后新建会话默认开启协作；下方一行小字说明它开的是共享任务板。

## 安装

插件必须同时进 profile 的三处，少一处会静默不挂载（服务照常启动、零报错）：

1. `~/.dsh/profiles/<profile>/package.json` 的 `dependencies` 里加 `"dsh-main-model-pool": "link:/path/to/dsh-main-model-pool"`；
2. 同一文件的 `dsh.profile.bundles` 数组里加 `"dsh-main-model-pool"`；
3. `~/.dsh/profiles/<profile>/cordis.patch.yml` 里加顶层条目覆盖 config（**必须带 `name`**，`configEditor.edit` 用 `id + name` 双条件匹配；漏了 `name` 保存时会追加重复条目）。

改完需要重启该 profile 的 DSH 进程才生效。

## 已知边界

- 没有抢占：已经在跑的轮次换不了模型；优先级/均衡顺序/同级组只影响创建时谁拿到名额。
- 没有硬排队：内核对会话并发没有上限也没有队列，想真的卡住只能在 `agent/created` 里 `await` 放行信号，那会让 `session/create` 的 RPC 一直 pending。本插件选择软限制 + 回退。
- 无统计视图（按需求只做配置）。

## 开发

```bash
/opt/homebrew/bin/node --test tests/*.test.js
```

端到端验证建议在隔离实例上做（不要重启生产进程）：

```bash
/opt/homebrew/bin/node ~/.local/bin/dsh web --port 3099 --no-open
```

## 设置页

「设置 → 主会话模型池」。下图分别是严格主备与均衡分配：

![严格主备](prototype/settings-live-strict.png)

![均衡分配](prototype/settings-live-balanced.png)

选均衡分配时「优先级」输入框置灰，值保留不丢；切回严格主备即可继续编辑。选同级均衡时「优先级」与「同级组」都可编辑，同级组默认 0（独占一组）。

分隔线下方是「**新会话启用智能体协作**」开关（独立于模型池总开关）：

![新会话启用智能体协作](prototype/settings-team-on.png)

## 许可

MIT
