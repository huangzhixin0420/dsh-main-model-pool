// 主会话模型池 —— Web GUI 设置页（客户端半身）。
//
// 手写 ModuleLoader 客户端，与同作者的 dsh-subagent-model-pool 同一套契约：
// dsh.client.platform = "web" + exports.apply / exports.inject。
//
// 配置落在 cordis.patch.yml 的 main-model-pool.config：
//   enabled: boolean                                            —— 标量，走 SettingsFormModel 的 staged/save
//   strategy: "strict-priority" | "balanced" | "tier-balanced"  —— 标量，同一表单通道提交
//   teamOnNewSession: boolean                                   —— 标量，同一表单通道提交
//   pools: Array<{ provider, model, maxConcurrent, weight, peerGroup }> —— 数组，走控制器自己的 scope.mutate
//
// 界面上的「优先级」在存储层就是 weight（严格主备按 weight 降序选，
// 同级均衡按组内最大 weight 定组间层级），字段名与 schema 保持一致，
// 不另造 priority，避免与服务端脱节。
// 「同级组」在存储层就是 peerGroup：0 表示独占一组，>0 时相同值互为同级。
// 均衡分配不使用 weight、严格主备不使用 peerGroup，但切换策略时它们的值
// 必须原样保留，不能清空。
//
// 两段提交的顺序不能反：先 form.save() 提交标量，再 scope.mutate 提交数组。
// form 在创建时捕获了 baseline.revision；若先 mutate，namespace revision 已递增，
// form.save() 必撞 settings/conflict 乐观锁（同参考实现 client.js:385-389 的注释）。
(function () {
  var SETTINGS_NS = "main-model-pool";
  var DEFAULT_MAX_CONCURRENT = 3;
  var DEFAULT_WEIGHT = 1;

  // 会改变 Host 侧模型目录的事件：adapter 增删、provider 模型列表变化、设置文档
  // 提交、凭据变更都会让候选集合失效，统一落到同一条静默刷新。
  var CATALOG_REMOTE_EVENTS = [
    "llm/models-updated",
    "llm/adapters-updated",
    "settings/document-updated",
    "credentials/record-updated",
    "credentials/reference-updated"
  ];

  // 策略枚举与标签的唯一真源：下拉选项、格式化、校验全部从这里派生。
  // 上次加策略漏项，就是因为「值」和「标签」各写了一份、只改了一处。
  var STRATEGY_OPTIONS = [
    { value: "strict-priority", label: "严格主备" },
    { value: "balanced", label: "均衡分配" },
    { value: "tier-balanced", label: "同级均衡" }
  ];
  var DEFAULT_STRATEGY = "strict-priority";
  var STRATEGY_VALUES = STRATEGY_OPTIONS.map(function (option) { return option.value; });

  /** 策略名归一：未知/缺省回落严格主备，与服务端 normalizeStrategy 同规则。 */
  function normalizeStrategy(value) {
    return STRATEGY_VALUES.indexOf(value) >= 0 ? value : DEFAULT_STRATEGY;
  }

  /**
   * 解析「≥1 的整数」。
   *
   * 只认纯十进制数字：空串、负数、小数、科学计数法、带空格之外的脏字符一律
   * 返回 undefined。返回 undefined 即视为该字段无效（红边 + 禁用保存）。
   */
  function parsePositiveInt(text) {
    if (typeof text !== "string") return undefined;
    var trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    var value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < 1) return undefined;
    return value;
  }

  /**
   * 解析「≥0 的整数」。
   *
   * 同级组的 0 是合法值（独占一组），不能复用 parsePositiveInt 的 ≥1；
   * 空串、负数、小数、科学计数法一律返回 undefined（红边 + 禁用保存）。
   */
  function parseNonNegativeInt(text) {
    if (typeof text !== "string") return undefined;
    var trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    var value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    return value;
  }

  /**
   * 候选路由的身份键；只用于查找。
   *
   * 用 JSON 编码而不是分隔符拼接：provider/model 自带分隔符时后者会碰撞
   * （a + "b\0c" 与 "a\0b" + c 同键）。
   */
  function poolKey(provider, model) {
    return JSON.stringify([provider, model]);
  }

  /** 从 poolKey 还原出 { provider, model }。 */
  function parsePoolKey(key) {
    var parts = JSON.parse(String(key));
    return { provider: parts[0], model: parts[1] };
  }

  /** 把已存配置归一成 { provider, model, maxConcurrent, weight, peerGroup } 数组。 */
  function normalizePools(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var entry = raw[i];
      if (typeof entry !== "object" || entry === null) continue;
      if (typeof entry.provider !== "string" || entry.provider.length === 0) continue;
      if (typeof entry.model !== "string" || entry.model.length === 0) continue;
      var maxConcurrent = entry.maxConcurrent;
      if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
        maxConcurrent = DEFAULT_MAX_CONCURRENT;
      }
      var weight = entry.weight;
      if (!Number.isInteger(weight) || weight < 1) weight = DEFAULT_WEIGHT;
      // 老配置没有 peerGroup：补 0（独占一组），与服务端 schema 的 default(0)
      // 保持同一套迁移语义。
      var peerGroup = entry.peerGroup;
      if (!Number.isInteger(peerGroup) || peerGroup < 0) peerGroup = 0;
      out.push({
        provider: entry.provider,
        model: entry.model,
        maxConcurrent: maxConcurrent,
        weight: weight,
        peerGroup: peerGroup
      });
    }
    return out;
  }

  window.__ModuleLoader__.load({
    id: "dsh-main-model-pool",
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
      var jsxRuntime = require("react/jsx-runtime");
      var primitives = require("@deepseek-ai/dsh-client-ui-primitives");
      var jsx = jsxRuntime.jsx;
      var jsxs = jsxRuntime.jsxs;

      // 视觉规格照 prototype/settings.html + states.html 的实测值。
      // 面板不跟随 DSH 主题变量：原型给的是固定深色值（#1B1B1C / #F9FAFB），
      // 混用别名变量会得到两套不同的观感。
      var CSS = [
        ".mmp-panel{box-sizing:border-box;width:100%;max-width:640px;padding:22px 24px 18px;border:1px solid rgba(255,255,255,.08);border-radius:20px;background:#1B1B1C;color:#F9FAFB;font-family:inherit;font-size:13px}",
        ".mmp-panel *{box-sizing:border-box}",

        // 标题区
        ".mmp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}",
        ".mmp-headText{min-width:0;max-width:470px}",
        ".mmp-title{font-size:15px;font-weight:600;line-height:20px;letter-spacing:.2px;color:#F9FAFB}",
        ".mmp-sub{margin-top:5px;font-size:12px;line-height:18px;color:#ADB2B8}",
        ".mmp-subMuted{margin-top:2px;color:#81858C}",

        // 开关 36×20
        ".mmp-switch{position:relative;flex:none;width:36px;height:20px;margin-top:2px;padding:0;border:0;border-radius:999px;background:#7AAAFF;cursor:pointer;transition:background .15s ease}",
        ".mmp-switch::after{content:\"\";position:absolute;top:2px;left:18px;width:16px;height:16px;border-radius:50%;background:#151517;transition:left .15s ease,background .15s ease}",
        ".mmp-switch.off{background:rgba(255,255,255,.16)}",
        ".mmp-switch.off::after{left:2px;background:#8E9298}",
        ".mmp-switch:disabled{cursor:not-allowed;opacity:.55}",
        ".mmp-switch:focus-visible{outline:2px solid rgba(122,170,255,.5);outline-offset:2px}",

        ".mmp-divider{height:1px;margin:16px 0 14px;background:rgba(255,255,255,.08)}",

        // 「新会话默认启用智能体协作」：一行（行高 32），右侧复用既有的
        // .mmp-switch 控件（36×20），不另造第二套开关视觉。
        ".mmp-teamRow{display:flex;align-items:center;height:32px;padding:0 8px;border-radius:8px}",
        ".mmp-teamLabel{flex:1 1 auto;min-width:0;font-size:13px;letter-spacing:.1px;color:#F9FAFB}",
        ".mmp-teamRow .mmp-switch{margin-top:0}",

        // 分配策略：行高 32、下拉 24 高、圆角 8，色值复用候选行输入框
        ".mmp-strategy{margin:0 0 10px}",
        ".mmp-strategyRow{display:flex;align-items:center;height:32px;padding:0 8px;border-radius:8px}",
        ".mmp-strategyLabel{flex:1 1 auto;min-width:0;font-size:13px;letter-spacing:.1px;color:#F9FAFB}",
        ".mmp-select{flex:none;width:120px;height:24px;padding:0 6px;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(255,255,255,.06);color:#F9FAFB;font-family:inherit;font-size:12px;outline:none;cursor:pointer}",
        ".mmp-select:focus{border-color:rgba(122,170,255,.8);box-shadow:0 0 0 2px rgba(122,170,255,.16)}",
        ".mmp-select:disabled{color:#81858C;border-color:rgba(255,255,255,.08);background:transparent;cursor:not-allowed}",
        ".mmp-select option{background:#1B1B1C;color:#F9FAFB}",
        ".mmp-hint{margin:0 8px 2px;font-size:11px;line-height:16px;letter-spacing:.2px;color:#81858C}",

        // 区块标题行
        ".mmp-sec{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:2px}",
        ".mmp-secTitle{font-size:13px;font-weight:500;line-height:20px;color:#F9FAFB}",
        ".mmp-secTitle span{margin-left:6px;font-size:12px;font-weight:400;color:#81858C}",
        ".mmp-link{padding:0;border:0;background:none;color:#7AAAFF;font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}",
        ".mmp-link:disabled{opacity:.4;cursor:not-allowed}",

        // 列表：停用态整体降透明
        ".mmp-groups{transition:opacity .15s ease}",
        ".mmp-groups.off{opacity:.5}",
        ".mmp-group{margin-top:12px}",
        ".mmp-groupName{margin-bottom:4px;font-size:11px;font-weight:500;letter-spacing:.2px;color:#81858C}",

        // 行 32 高、左右 8、间距 2
        ".mmp-row{position:relative;display:flex;align-items:center;height:32px;margin-bottom:2px;padding:0 8px;border-radius:8px}",
        ".mmp-row.on{background:rgba(255,255,255,.035)}",
        ".mmp-row.bad{margin-bottom:22px}",
        ".mmp-cb{flex:none;width:14px;height:14px;margin:0 10px 0 0;accent-color:#7AAAFF;cursor:pointer}",
        ".mmp-cb:disabled{cursor:not-allowed}",
        ".mmp-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;letter-spacing:.1px;color:#ADB2B8}",
        ".mmp-row.on .mmp-name{color:#F9FAFB}",
        ".mmp-field{display:flex;flex:none;align-items:center;gap:5px;margin-left:9px}",
        ".mmp-field label{font-size:11px;letter-spacing:0;color:#81858C;white-space:nowrap}",
        ".mmp-num{width:50px;height:24px;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(255,255,255,.06);color:#F9FAFB;font-family:inherit;font-size:12px;text-align:center;outline:none}",
        ".mmp-num::placeholder{color:#81858C;opacity:.8}",
        ".mmp-num.on{border-color:rgba(122,170,255,.5)}",
        ".mmp-num:focus{border-color:rgba(122,170,255,.8);box-shadow:0 0 0 2px rgba(122,170,255,.16)}",
        ".mmp-num:disabled{color:#81858C;border-color:rgba(255,255,255,.08);background:transparent;cursor:not-allowed}",
        ".mmp-num.bad{border-color:#FF6E6E;color:#FF9C9C;background:rgba(255,110,110,.06)}",
        ".mmp-err{position:absolute;right:8px;top:34px;font-size:11px;letter-spacing:.2px;color:#FF8A8A}",

        // 空目录 / 失败提示
        ".mmp-empty{margin:12px 0 0;padding:10px 6px;font-size:12px;line-height:18px;color:#81858C;text-align:center}",
        ".mmp-note{margin:0 0 12px;font-size:12px;line-height:18px;color:#ADB2B8}",
        ".mmp-failed{margin:12px 0 0;font-size:12px;line-height:18px;color:#FF8A8A}",
        ".mmp-catalogError{margin:6px 0 0;font-size:11px;line-height:16px;color:#FF8A8A}",
        ".mmp-retry{margin-left:6px;padding:0;border:0;background:none;color:#7AAAFF;font-family:inherit;font-size:11px;cursor:pointer}",

        // 底部一行：左汇总、右按钮
        ".mmp-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:16px}",
        ".mmp-summary{font-size:11px;letter-spacing:.2px;color:#81858C}",
        ".mmp-actions{display:flex;flex:none;align-items:center;gap:8px}",
        ".mmp-ghost{display:inline-flex;align-items:center;height:28px;padding:0 10px;border:0;border-radius:8px;background:none;color:#CFD3D6;font-family:inherit;font-size:12px;cursor:pointer}",
        ".mmp-ghost:disabled{opacity:.4;cursor:not-allowed}",
        ".mmp-primary{display:inline-flex;align-items:center;height:28px;padding:0 14px;border:0;border-radius:8px;background:#F9FAFB;color:#151717;font-family:inherit;font-size:12px;font-weight:500;cursor:pointer}",
        ".mmp-primary:disabled{background:rgba(249,250,251,.28);color:rgba(21,21,23,.55);cursor:not-allowed}"
      ].join("");
      if (typeof document !== "undefined" && typeof document.querySelector === "function"
        && document.querySelector("style[data-main-model-pool-css]") === null) {
        var style = document.createElement("style");
        style.setAttribute("data-main-model-pool-css", "true");
        style.textContent = CSS;
        document.head.appendChild(style);
      }

      // 布尔标量的 field 描述：SettingsFormModel 只有 text/number 两个现成工厂，
      // 但 spec 本身是开放的（{field, format, parse}），这里把 true/false
      // 编码成 "true"/"false" 文本，仍然走 staged → plan → mutate 这条正路。
      var ENABLED_SPEC = {
        field: "enabled",
        format: function (value) { return value === false ? "false" : "true"; },
        parse: function (text) {
          if (text === "true") return { kind: "set", value: true };
          if (text === "false") return { kind: "set", value: false };
          return undefined;
        }
      };

      // 策略是标量，和 enabled 一样走 SettingsFormModel 的 staged/save，
      // 不另走 scope.mutate：一条通道提交，少一次乐观锁风险。
      var STRATEGY_SPEC = {
        field: "strategy",
        format: function (value) { return normalizeStrategy(value); },
        parse: function (text) {
          return STRATEGY_VALUES.indexOf(text) >= 0 ? { kind: "set", value: text } : undefined;
        }
      };

      // 「新会话默认启用智能体协作」也是标量，和 enabled / strategy 共用
      // 同一条 staged → plan → mutate 通道，一次 form.save() 全提交。
      var TEAM_SPEC = {
        field: "teamOnNewSession",
        format: function (value) { return value === true ? "true" : "false"; },
        parse: function (text) {
          if (text === "true") return { kind: "set", value: true };
          if (text === "false") return { kind: "set", value: false };
          return undefined;
        }
      };

      // pools 必须作为正式字段注册：SettingsFormModel 的 specs 里没有它时，
      // 任何 field("pools")/队列路径都会当作「没有这个字段」，改动无法进入
      // 待提交队列，保存时被静默丢弃且没有任何报错。
      //
      // 注意：注册 ≠ 用 form 提交。pools 的实际写入由控制器 scope.mutate 完成
      // （见 save()），这里只提供字段身份与合法序列化，避免误走标量通道。
      var POOLS_SPEC = {
        field: "pools",
        format: function (value) {
          try { return JSON.stringify(Array.isArray(value) ? value : []); } catch (error) { return "[]"; }
        },
        parse: function (text) {
          try {
            var value = JSON.parse(text);
            return Array.isArray(value) ? { kind: "set", value: value } : undefined;
          } catch (error) {
            return undefined;
          }
        }
      };

      /**
       * 控制器：标量（enabled）交给 SettingsFormModel，数组（pools）走本地草稿 +
       * scope.mutate 直接写。
       *
       * actions() 只暴露 edit/resetField/discard/save，没有读取待提交队列的入口，
       * 所以「标量 + 数组」只能分两段提交，不能把数组塞进表单再统一 save。
       */
      function ModelPoolController(scope, ctx) {
        var self = this;
        this.scope = scope;
        this.ctx = ctx;
        this.catalogGroups = [];
        this.catalogStatus = "idle";
        this.catalogFailure = undefined;
        // 目录请求的单调世代：每次发起刷新递增，响应回来时对不上就丢弃，
        // 避免事件连发时旧响应覆盖新目录。
        this.catalogGeneration = 0;
        // ctx.remote.$on / ctx.on 返回的 disposer，dispose() 时逐个摘掉。
        this.catalogSubscriptions = [];
        this.disposed = false;
        this.draft = undefined;   // 草稿池；undefined 表示未改动（直接读已存配置）
        this.saving = false;
        this.failed = false;
        this.form = new primitives.SettingsFormModel(scope, [ENABLED_SPEC, STRATEGY_SPEC, TEAM_SPEC, POOLS_SPEC]);
        this.actions = this.form.actions();
        this.store = this.form.bind(function () { return self.projection(); });
        this.unsubscribe = scope.subscribe(function () {
          if (self.catalogStatus === "idle") self.loadCatalog();
          self.publish();
        });
        // 先挂事件订阅，再拉首屏目录：订阅期间目录状态仍为 idle。
        this.subscribeCatalogEvents();
        if (this.catalogStatus === "idle") this.loadCatalog();
      }

      /**
       * 订阅会让模型目录失效的 Host 事件，全部落到同一条静默刷新。
       *
       * 订阅必须逐条兜住：没有事件转发能力的宿主里 ctx.remote.$on 会直接抛
       * （forwarded events require interactions=answer），设置页不能因此崩掉，
       * 只能降级为保留手动「重试」。disposer 存进 catalogSubscriptions，
       * 由 dispose() 统一摘除（registerSettings 用 ctx.effect 兜住 dispose）。
       */
      ModelPoolController.prototype.subscribeCatalogEvents = function () {
        var self = this;
        var ctx = this.ctx;
        if (!ctx) return;
        var refresh = function () { self.loadCatalog(); };
        var push = function (dispose) {
          if (typeof dispose === "function") self.catalogSubscriptions.push(dispose);
        };
        for (var i = 0; i < CATALOG_REMOTE_EVENTS.length; i++) {
          try {
            push(ctx.remote.$on(CATALOG_REMOTE_EVENTS[i], refresh));
          } catch (error) {
            // 单个事件订阅失败不阻断其它通道，更不阻断设置页。
          }
        }
        // connection/reset 是本地连接事件（不走 remote 转发）：连接换代后
        // 旧 Host 的目录缓存作废，清空重拉，但草稿原样保留。
        try {
          push(ctx.on("connection/reset", function () { self.resetConnection(); }));
        } catch (error) {
          // 同上：订阅不可用时只剩手动重试。
        }
      };

      ModelPoolController.prototype.publish = function () {
        this.store.set(this.projection());
      };

      ModelPoolController.prototype.isWritable = function () {
        var snapshot = this.scope.getSnapshot();
        return !snapshot || snapshot.writable !== false;
      };

      /** 当前编辑态的启用值（含未保存的 staged 值）。 */
      ModelPoolController.prototype.enabled = function () {
        return this.form.field("enabled").text === "true";
      };

      /** 当前编辑态的策略（含未保存的 staged 值）。 */
      ModelPoolController.prototype.strategy = function () {
        return normalizeStrategy(this.form.field("strategy").text);
      };

      /** 当前编辑态的「新会话默认启用智能体协作」（含未保存的 staged 值）。 */
      ModelPoolController.prototype.teamOnNewSession = function () {
        return this.form.field("teamOnNewSession").text === "true";
      };

      /** 切换「新会话默认启用智能体协作」。 */
      ModelPoolController.prototype.setTeamOnNewSession = function (value) {
        if (this.saving || !this.isWritable()) return;
        this.actions.edit("teamOnNewSession", value === true ? "true" : "false");
        this.failed = false;
        this.publish();
      };

      /** 已存配置里的池（Host 侧真值）。 */
      ModelPoolController.prototype.currentPools = function () {
        var snapshot = this.scope.getSnapshot();
        return normalizePools(snapshot && snapshot.value ? snapshot.value.pools : undefined);
      };

      /**
       * 当前展示用的行映射（key → 草稿/已存值）。
       *
       * 草稿存在时以草稿为准；否则每次从已存配置重建（放弃更改后即「重读」）。
       * 值统一存字符串，才能保留 "0"、""、"abc" 这些中间态并标红。
       */
      ModelPoolController.prototype.rowsMap = function () {
        if (this.draft !== undefined) return this.draft;
        var map = {};
        var pools = this.currentPools();
        for (var i = 0; i < pools.length; i++) {
          var pool = pools[i];
          map[poolKey(pool.provider, pool.model)] = {
            provider: pool.provider,
            model: pool.model,
            limit: String(pool.maxConcurrent),
            weight: String(pool.weight),
            peerGroup: String(pool.peerGroup)
          };
        }
        return map;
      };

      /** 确保草稿存在（基于当前已存值深拷贝）。 */
      ModelPoolController.prototype.beginDraft = function () {
        if (this.draft === undefined) {
          var source = this.rowsMap();
          var draft = {};
          var keys = Object.keys(source);
          for (var i = 0; i < keys.length; i++) {
            var entry = source[keys[i]];
            draft[keys[i]] = {
              provider: entry.provider,
              model: entry.model,
              limit: entry.limit,
              weight: entry.weight,
              peerGroup: entry.peerGroup
            };
          }
          this.draft = draft;
        }
        return this.draft;
      };

      /** 单行装饰：勾选态、编辑文本、校验结果。 */
      ModelPoolController.prototype.decorateRow = function (key, provider, model, name, entry, stale) {
        var selected = entry !== undefined;
        var limitText = selected ? entry.limit : "";
        var weightText = selected ? entry.weight : "";
        var peerGroupText = selected ? entry.peerGroup : "";
        var limitValue = selected ? parsePositiveInt(limitText) : undefined;
        var weightValue = selected ? parsePositiveInt(weightText) : undefined;
        var peerGroupValue = selected ? parseNonNegativeInt(peerGroupText) : undefined;
        return {
          key: key,
          provider: provider,
          model: model,
          name: name || model,
          stale: stale === true,
          selected: selected,
          limitText: limitText,
          weightText: weightText,
          peerGroupText: peerGroupText,
          limitValue: limitValue,
          weightValue: weightValue,
          peerGroupValue: peerGroupValue,
          limitInvalid: selected && limitValue === undefined,
          weightInvalid: selected && weightValue === undefined,
          peerGroupInvalid: selected && peerGroupValue === undefined,
          invalid: selected && (
            limitValue === undefined ||
            weightValue === undefined ||
            peerGroupValue === undefined
          )
        };
      };

      /**
       * 生成渲染视图：按 provider 分组的实时目录 + 目录里已消失但仍被配置的候选。
       *
       * 孤儿候选必须显示，否则用户既看不到它、也没法把它从池里删掉。
       */
      ModelPoolController.prototype.view = function () {
        var self = this;
        var map = this.rowsMap();
        var groups = [];
        var seen = {};
        var catalogCount = 0;
        var selectedCount = 0;
        var totalConcurrency = 0;
        var invalidCount = 0;
        var catalog = Array.isArray(this.catalogGroups) ? this.catalogGroups : [];

        function tally(row) {
          if (!row.selected) return;
          selectedCount++;
          if (row.limitInvalid) invalidCount++;
          else totalConcurrency += row.limitValue;
          if (row.weightInvalid) invalidCount++;
          if (row.peerGroupInvalid) invalidCount++;
        }

        for (var g = 0; g < catalog.length; g++) {
          var group = catalog[g];
          if (!group || typeof group !== "object") continue;
          var provider = typeof group.id === "string" ? group.id : String(group.id);
          var models = Array.isArray(group.models) ? group.models : [];
          var rows = [];
          for (var m = 0; m < models.length; m++) {
            var model = models[m];
            var modelId = typeof model === "string" ? model : (model && model.id);
            if (typeof modelId !== "string" || modelId.length === 0) continue;
            var key = poolKey(provider, modelId);
            if (seen[key] === true) continue;   // 同一路由在目录里重复出现时只留一行
            seen[key] = true;
            catalogCount++;
            var name = typeof model === "string" ? model : (model.name || modelId);
            var row = self.decorateRow(key, provider, modelId, name, map[key], false);
            tally(row);
            rows.push(row);
          }
          if (rows.length > 0) {
            groups.push({ id: provider, name: group.name || provider, rows: rows });
          }
        }

        var keys = Object.keys(map);
        var orphans = [];
        for (var k = 0; k < keys.length; k++) {
          if (seen[keys[k]] === true) continue;
          var entry = map[keys[k]];
          var orphan = self.decorateRow(keys[k], entry.provider, entry.model, entry.model, entry, true);
          tally(orphan);
          orphans.push(orphan);
        }
        if (orphans.length > 0) {
          groups.push({ id: "\u0000stale", name: "已不在模型目录中", rows: orphans });
        }

        return {
          groups: groups,
          selectedCount: selectedCount,
          totalCount: catalogCount + orphans.length,
          totalConcurrency: totalConcurrency,
          invalidCount: invalidCount,
          catalogEmpty: catalogCount === 0
        };
      };

      /** 待提交的池（按草稿插入顺序，数字已归一）。 */
      ModelPoolController.prototype.desiredPools = function () {
        var map = this.rowsMap();
        var keys = Object.keys(map);
        var out = [];
        for (var i = 0; i < keys.length; i++) {
          var entry = map[keys[i]];
          var limit = parsePositiveInt(entry.limit);
          var weight = parsePositiveInt(entry.weight);
          var peerGroup = parseNonNegativeInt(entry.peerGroup);
          out.push({
            provider: entry.provider,
            model: entry.model,
            maxConcurrent: limit === undefined ? DEFAULT_MAX_CONCURRENT : limit,
            weight: weight === undefined ? DEFAULT_WEIGHT : weight,
            peerGroup: peerGroup === undefined ? 0 : peerGroup
          });
        }
        return out;
      };

      ModelPoolController.prototype.isDirty = function () {
        if (this.draft === undefined) return false;
        var current = this.currentPools();
        var desired = this.desiredPools();
        if (current.length !== desired.length) return true;
        for (var i = 0; i < current.length; i++) {
          if (current[i].provider !== desired[i].provider) return true;
          if (current[i].model !== desired[i].model) return true;
          if (current[i].maxConcurrent !== desired[i].maxConcurrent) return true;
          if (current[i].weight !== desired[i].weight) return true;
          if (current[i].peerGroup !== desired[i].peerGroup) return true;
        }
        return false;
      };

      ModelPoolController.prototype.projection = function () {
        var snapshot = this.scope.getSnapshot();
        var available = snapshot === undefined || snapshot === null ? true : snapshot.status === "ready";
        var writable = snapshot === undefined || snapshot === null ? true : snapshot.writable !== false;
        var view = this.view();
        var shell = this.form.shell();
        var enabled = this.enabled();
        var strategy = this.strategy();
        var dirty = this.isDirty() || shell.dirty === true;

        var summary;
        if (!enabled) {
          summary = "已停用，配置保留";
        } else {
          summary = "已选 " + view.selectedCount + " 个候选，并发上限合计 " + view.totalConcurrency;
          if (view.invalidCount > 0) summary += " · 有 " + view.invalidCount + " 项无效";
        }

        return {
          available: available,
          writable: writable,
          enabled: enabled,
          strategy: strategy,
          strategyOptions: STRATEGY_OPTIONS,
          teamOnNewSession: this.teamOnNewSession(),
          dirty: dirty,
          // 停用态静态（无未保存改动）时 dirty=false，保存自然禁用。
          canSave: writable && !this.saving && view.invalidCount === 0 && dirty,
          failed: this.failed,
          saving: this.saving,
          groups: view.groups,
          selectedCount: view.selectedCount,
          totalCount: view.totalCount,
          totalConcurrency: view.totalConcurrency,
          invalidCount: view.invalidCount,
          catalogEmpty: view.catalogEmpty,
          catalogStatus: this.catalogStatus,
          catalogFailure: this.catalogFailure,
          // 只在「首屏从未拿到过目录」时显示 loading；刷新期间保留旧列表。
          catalogPending: this.catalogStatus === "loading" && this.catalogGroups.length === 0,
          summary: summary
        };
      };

  // 读取「实时模型目录」入口的兼容解析。
  //
  // 0.3.0 把模型目录 RPC 从 `session/modelCatalog` 挪到了 `models/catalog`，
  // 官方客户端 dsh-client-ui-model-selection@0.3.0-rc.1 的 catalog.ts:57 写的是
  // `ctx.remote.models.catalog()`；0.2.2 的同一文件 :56 是
  // `ctx.remote.session.modelCatalog()`。两者响应信封一致（{ ok, value:{groups,failures} }）。
  //
  // `remote.models` 是 0.3.0 才注册的 cordis 服务（名字带点，是独立服务，
  // 不是 remote 对象的属性）：0.2.2 上不存在，所以**不能**写进 inject ——
  // inject 里缺服务会让整个 fiber 永久 PENDING、插件静默不挂载。
  // 用 ctx.get（cordis 4.1/4.2 同签名，未注册返回 undefined）探测，再退回旧路径。
  function resolveModelCatalog(scope) {
    var models;
    try {
      models = scope && typeof scope.get === "function" ? scope.get("remote.models") : undefined;
    } catch (error) {
      models = undefined;
    }
    if (models && typeof models.catalog === "function") {
      return {
        source: "remote.models.catalog",
        call: function () { return models.catalog(); }
      };
    }
    var remote;
    try {
      remote = scope && scope.remote;
    } catch (error) {
      remote = undefined;
    }
    if (remote && remote.session && typeof remote.session.modelCatalog === "function") {
      return {
        source: "remote.session.modelCatalog",
        call: function () { return remote.session.modelCatalog(); }
      };
    }
    return null;
  }

      /**
       * 刷新实时模型目录（provider 分组 + 模型列表）。
       *
       * 每次调用都递增 generation 并立即发请求，不做「loading 中直接返回」：
       * 事件连发时会有多个请求同时在飞，响应回来时 generation 对不上的一律
       * 丢弃，保证最终生效的是最后一次请求（旧响应不会覆盖新目录）。
       *
       * 刷新期间不清空 catalogGroups，列表不闪空；只有首屏从未拿到过目录
       * 时才由投影层显示「正在读取模型目录…」。
       */
      ModelPoolController.prototype.loadCatalog = function () {
        var self = this;
        if (this.disposed) return;
        var generation = this.catalogGeneration + 1;
        this.catalogGeneration = generation;
        // ctx.remote 是 cordis 服务代理，未 inject 时读属性会直接抛，必须先兜住；
        // remote.models（0.3.0）与 remote.session.modelCatalog（0.2.2）的分支在
        // resolveModelCatalog 里统一解析，见其注释。
        var catalog = resolveModelCatalog(this.ctx);
        if (!catalog) {
          this.catalogStatus = "error";
          this.catalogFailure = "当前会话不支持模型目录，无法列出候选。";
          this.publish();
          return;
        }
        this.catalogStatus = "loading";
        this.publish();
        var pending;
        try {
          pending = catalog.call();
        } catch (error) {
          pending = Promise.reject(error);
        }
        Promise.resolve(pending).then(function (response) {
          if (generation !== self.catalogGeneration) return;   // 乱序旧响应：整份丢弃
          if (response && response.ok && response.value) {
            self.catalogGroups = Array.isArray(response.value.groups) ? response.value.groups : [];
            self.catalogStatus = "ready";
            self.catalogFailure = (response.value.failures || []).length > 0
              ? "部分 provider 读取失败：" + response.value.failures.map(function (failure) {
                return failure.name || failure.id || "未知";
              }).join("、")
              : undefined;
          } else {
            // 刷新失败保留旧目录，只把状态与失败原因写出去，UI 给出「重试」。
            self.catalogStatus = "error";
            self.catalogFailure = "读取模型目录失败。";
          }
          self.publish();
        }, function () {
          if (generation !== self.catalogGeneration) return;
          self.catalogStatus = "error";
          self.catalogFailure = "读取模型目录失败。";
          self.publish();
        });
      };

      /**
       * 连接换代：Host 侧目录缓存作废后清空重拉。
       *
       * 只清目录，绝不动 this.draft —— 用户未保存的池编辑必须原样保留。
       */
      ModelPoolController.prototype.resetConnection = function () {
        if (this.disposed) return;
        this.catalogGroups = [];
        this.loadCatalog();
      };

      /** 勾选 / 取消一个候选。 */
      ModelPoolController.prototype.toggleRow = function (key) {
        if (this.saving || !this.isWritable() || !this.enabled()) return;
        var draft = this.beginDraft();
        if (Object.prototype.hasOwnProperty.call(draft, key)) {
          delete draft[key];
        } else {
          var route = parsePoolKey(key);
          draft[key] = {
            provider: route.provider,
            model: route.model,
            limit: String(DEFAULT_MAX_CONCURRENT),
            weight: String(DEFAULT_WEIGHT),
            peerGroup: "0"
          };
        }
        this.failed = false;
        this.publish();
      };

      /** 改某行的并发上限、优先级或同级组（字段名：limit / weight / peerGroup）。 */
      ModelPoolController.prototype.setField = function (key, field, text) {
        if (this.saving || !this.isWritable() || !this.enabled()) return;
        var draft = this.beginDraft();
        if (Object.prototype.hasOwnProperty.call(draft, key) !== true) return;
        draft[key][field] = text;
        this.failed = false;
        this.publish();
      };

      /** 切换策略：标量，走表单暂存；非法值直接忽略。 */
      ModelPoolController.prototype.setStrategy = function (value) {
        if (this.saving || !this.isWritable() || !this.enabled()) return;
        if (STRATEGY_VALUES.indexOf(value) < 0) return;
        this.actions.edit("strategy", value);
        this.failed = false;
        this.publish();
      };

      /** 清空已选（只清勾选，不动标量 staged）。 */
      ModelPoolController.prototype.clearSelected = function () {
        if (this.saving || !this.isWritable() || !this.enabled()) return;
        this.draft = {};
        this.failed = false;
        this.publish();
      };

      /** 放弃更改：丢掉暂存的标量与草稿，重新读已存配置。 */
      ModelPoolController.prototype.discard = function () {
        if (this.saving) return;
        this.draft = undefined;
        this.failed = false;
        this.actions.discard();
        this.publish();
      };

      /**
       * 提交：先 form.save()（enabled / strategy），再 scope.mutate（pools）。
       *
       * 顺序关键：SettingsFormModel.save 显式携带创建时捕获的 baseline.revision；
       * 若先 mutate 数组，namespace revision 已递增，form.save 必撞
       * settings/conflict 乐观锁。两段都必须成功才算保存成功。
       */
      ModelPoolController.prototype.save = function () {
        var self = this;
        var snapshot = this.scope.getSnapshot();
        if (this.saving || !snapshot || snapshot.writable === false) return;
        if (this.view().invalidCount > 0) return;

        var poolsDirty = this.isDirty();
        var shell = this.form.shell();
        if (!poolsDirty && shell.dirty !== true) return;

        this.saving = true;
        this.failed = false;
        this.publish();

        var formWriting = shell.dirty === true
          ? Promise.resolve(this.form.save()).then(function () {
            return self.form.shell().failed !== true;
          }, function () {
            return false;
          })
          : Promise.resolve(true);

        var writing = formWriting.then(function (formOk) {
          if (!formOk) return false;
          if (!poolsDirty) return true;
          return Promise.resolve(self.scope.mutate([{
            op: "set",
            path: ["pools"],
            value: self.desiredPools().map(function (item) {
              return {
                provider: item.provider,
                model: item.model,
                maxConcurrent: item.maxConcurrent,
                weight: item.weight,
                peerGroup: item.peerGroup
              };
            })
          }])).then(function (result) {
            // scope.mutate 可能用 resolve(false) 表达失败（不是 reject），两种都要接住。
            return result !== false;
          }, function () { return false; });
        });

        writing.then(function (ok) {
          if (!ok) {
            self.saving = false;
            self.failed = true;
            self.publish();
            return undefined;
          }
          if (poolsDirty) self.draft = undefined;
          self.saving = false;
          self.failed = false;
          self.publish();
          return true;
        }, function () {
          self.saving = false;
          self.failed = true;
          self.publish();
        });
      };

      ModelPoolController.prototype.inject = function () {
        var self = this;
        // actions 提供 edit/resetField/discard；save 由本控制器接管（要连带写数组）。
        return Object.assign({}, this.actions, {
          hooks: { modelPool: this.store },
          setEnabled: function (enabled) {
            self.actions.edit("enabled", enabled ? "true" : "false");
          },
          setStrategy: function (value) { self.setStrategy(value); },
          setTeamOnNewSession: function (value) { self.setTeamOnNewSession(value); },
          toggleRow: function (key) { self.toggleRow(key); },
          setLimit: function (key, value) { self.setField(key, "limit", value); },
          setWeight: function (key, value) { self.setField(key, "weight", value); },
          setPeerGroup: function (key, value) { self.setField(key, "peerGroup", value); },
          clearSelected: function () { self.clearSelected(); },
          retryCatalog: function () {
            self.loadCatalog();
          },
          save: function () { self.save(); },
          discard: function () { self.discard(); }
        });
      };

      ModelPoolController.prototype.dispose = function () {
        var i;
        this.disposed = true;
        // 先摘事件订阅，避免销毁过程中再触发一次刷新。
        for (i = 0; i < this.catalogSubscriptions.length; i++) {
          try {
            this.catalogSubscriptions[i]();
          } catch (error) {
            // 单个 disposer 失败不阻断其余清理。
          }
        }
        this.catalogSubscriptions = [];
        if (this.unsubscribe) this.unsubscribe();
        this.form.dispose();
      };

      /**
       * 单行渲染。置灰按策略分别判（设计稿 6.1 的表格）：
       * - strict-priority：weight 可编辑，peerGroup 置灰（该策略不看同级组）；
       * - balanced：两者都置灰（该策略既不看 weight 也不看 peerGroup）；
       * - tier-balanced：两者都可编辑（组间层级看 weight，组内均衡看 peerGroup）。
       * 直接传 strategy、不传两个独立布尔：四种组合由一张表决定，避免拼出
       * 语义上不存在的状态。置灰但保留值，切回可用策略时原样恢复，不清空。
       */
      function renderRow(row, listDisabled, handlers, strategy) {
        var selected = row.selected;
        // 按设计稿 6.1 的表格逐策略给「可编辑」：未来新增策略默认置灰，
        // 比默认可编辑安全；不依赖「当前只有三种策略」这个隐含前提。
        var weightEditable = strategy === "strict-priority" || strategy === "tier-balanced";
        var peerGroupEditable = strategy === "tier-balanced";
        var balanced = strategy === "balanced";
        var weightDisabled = listDisabled || !selected || !weightEditable;
        var peerGroupDisabled = listDisabled || !selected || !peerGroupEditable;
        var limitClass = "mmp-num" + (row.limitInvalid ? " bad" : (selected && !listDisabled ? " on" : ""));
        var weightClass = "mmp-num" + (row.weightInvalid ? " bad" : (selected && !weightDisabled ? " on" : ""));
        var peerGroupClass = "mmp-num" + (row.peerGroupInvalid ? " bad" : (selected && !peerGroupDisabled ? " on" : ""));
        // 错误文案按字段给：并发/优先级要求 ≥1，同级组允许 0，不能共用一句。
        var errorText = "";
        if (row.limitInvalid || row.weightInvalid) errorText = "应为 ≥1 的整数";
        if (row.peerGroupInvalid) {
          errorText = errorText.length > 0
            ? errorText + "；同级组应为 ≥0 的整数"
            : "同级组应为 ≥0 的整数";
        }
        return jsxs("div", {
          className: "mmp-row" + (selected ? " on" : "") + (row.invalid ? " bad" : ""),
          "data-mmp-row": row.key,
          "data-mmp-selected": selected ? "true" : "false",
          children: [
            jsx("input", {
              type: "checkbox",
              className: "mmp-cb",
              checked: selected,
              disabled: listDisabled,
              "aria-label": row.name,
              "data-mmp-checkbox": row.key,
              onChange: function () { handlers.toggleRow(row.key); }
            }),
            jsx("span", { className: "mmp-name", children: row.name }),
            jsxs("div", {
              className: "mmp-field",
              children: [
                jsx("label", { children: "并发" }),
                jsx("input", {
                  type: "text",
                  inputMode: "numeric",
                  autoComplete: "off",
                  className: limitClass,
                  value: selected ? row.limitText : "",
                  placeholder: selected ? "" : "—",
                  disabled: listDisabled || !selected,
                  "aria-label": row.name + " 并发上限",
                  "aria-invalid": row.limitInvalid ? "true" : undefined,
                  "data-mmp-limit": row.key,
                  onChange: function (event) { handlers.setLimit(row.key, event.currentTarget.value); }
                })
              ]
            }),
            jsxs("div", {
              className: "mmp-field",
              children: [
                jsx("label", { children: "优先级" }),
                jsx("input", {
                  type: "text",
                  inputMode: "numeric",
                  autoComplete: "off",
                  className: weightClass,
                  value: selected ? row.weightText : "",
                  placeholder: selected ? "" : "—",
                  disabled: weightDisabled,
                  // 置灰时也在行内给出原因，避免用户以为是保存中/未勾选。
                  title: balanced ? "均衡分配不使用优先级" : undefined,
                  "aria-label": row.name + " 优先级",
                  "aria-invalid": row.weightInvalid ? "true" : undefined,
                  "data-mmp-weight": row.key,
                  onChange: function (event) { handlers.setWeight(row.key, event.currentTarget.value); }
                })
              ]
            }),
            jsxs("div", {
              className: "mmp-field",
              children: [
                jsx("label", { children: "同级组" }),
                jsx("input", {
                  type: "text",
                  inputMode: "numeric",
                  autoComplete: "off",
                  className: peerGroupClass,
                  value: selected ? row.peerGroupText : "",
                  placeholder: selected ? "" : "—",
                  disabled: peerGroupDisabled,
                  title: peerGroupEditable ? undefined : "仅同级均衡策略使用同级组",
                  "aria-label": row.name + " 同级组",
                  "aria-invalid": row.peerGroupInvalid ? "true" : undefined,
                  "data-mmp-peer-group": row.key,
                  onChange: function (event) { handlers.setPeerGroup(row.key, event.currentTarget.value); }
                })
              ]
            }),
            row.invalid
              ? jsx("div", { className: "mmp-err", children: errorText })
              : null
          ]
        }, row.key);
      }

      function MainModelPoolSettings(props) {
        var state = props.useModelPool(function (snapshot) { return snapshot; });

        if (!state.available) {
          return jsx("section", {
            className: "mmp-panel",
            "data-main-model-pool-settings": true,
            children: jsx("p", { className: "mmp-note", children: "插件当前未运行，暂时无法配置。" })
          });
        }

        var formDisabled = !state.writable || state.saving;
        var listDisabled = formDisabled || !state.enabled;
        var handlers = {
          toggleRow: props.toggleRow,
          setLimit: props.setLimit,
          setWeight: props.setWeight,
          setPeerGroup: props.setPeerGroup
        };

        var listChildren = [];
        if (state.catalogPending === true) {
          listChildren.push(jsx("div", { className: "mmp-empty", children: "正在读取模型目录…" }, "loading"));
        } else {
          if (state.catalogEmpty) {
            listChildren.push(jsx("div", {
              className: "mmp-empty",
              children: "模型目录为空，请先检查 provider 配置"
            }, "empty"));
          }
          for (var g = 0; g < state.groups.length; g++) {
            var group = state.groups[g];
            listChildren.push(jsxs("div", {
              className: "mmp-group",
              "data-mmp-group": group.id,
              children: [
                jsx("div", { className: "mmp-groupName", children: group.name }),
                group.rows.map(function (row) {
                  return renderRow(row, listDisabled, handlers, state.strategy);
                })
              ]
            }, group.id));
          }
          if (state.catalogStatus === "error" && state.catalogFailure) {
            listChildren.push(jsxs("p", {
              className: "mmp-catalogError",
              children: [
                state.catalogFailure,
                jsx("button", {
                  type: "button",
                  className: "mmp-retry",
                  onClick: props.retryCatalog,
                  children: "重试"
                })
              ]
            }, "catalog-error"));
          }
        }

        var children = [];

        children.push(jsxs("div", {
          className: "mmp-head",
          children: [
            jsxs("div", {
              className: "mmp-headText",
              children: [
                jsx("div", { className: "mmp-title", children: "主会话模型池" }),
                jsx("div", {
                  className: "mmp-sub",
                  children: "新建会话时按所选策略从池中选模型，池内全部占满则回退全局默认模型。"
                }),
                jsx("div", {
                  className: "mmp-sub mmp-subMuted",
                  children: "已有会话、fork 与子代理不受影响。"
                })
              ]
            }),
            jsx("button", {
              type: "button",
              role: "switch",
              className: "mmp-switch" + (state.enabled ? "" : " off"),
              "aria-checked": state.enabled ? "true" : "false",
              "aria-label": "启用主会话模型池",
              "data-mmp-switch": state.enabled ? "on" : "off",
              disabled: formDisabled,
              onClick: function () { props.setEnabled(!state.enabled); }
            })
          ]
        }, "head"));

        children.push(jsx("div", { className: "mmp-divider" }, "divider"));

        // 「新会话默认启用智能体协作」：与模型池无关的独立开关。
        // 放在分隔线之下、策略之上：它是「新建会话时的默认行为」，层级
        // 高于「从池里选哪个模型」。
        children.push(jsx("div", {
          className: "mmp-teamRow",
          "data-mmp-team-row": true,
          children: [
            jsx("span", {
              className: "mmp-teamLabel",
              "data-mmp-team-label": true,
              children: "新会话启用智能体协作"
            }),
            jsx("button", {
              type: "button",
              role: "switch",
              className: "mmp-switch" + (state.teamOnNewSession ? "" : " off"),
              "aria-checked": state.teamOnNewSession ? "true" : "false",
              "aria-label": "新会话启用智能体协作",
              "data-mmp-team-switch": state.teamOnNewSession ? "on" : "off",
              disabled: formDisabled,
              onClick: function () { props.setTeamOnNewSession(!state.teamOnNewSession); }
            })
          ]
        }, "team"));

        children.push(jsx("div", {
          className: "mmp-hint",
          "data-mmp-team-hint": true,
          children: "开启后，新建会话默认打开智能体团队协作（共享任务板）。"
        }, "team-hint"));

        // 分配策略在候选列表上方：先定策略，再理解「优先级」为何可能置灰。
        children.push(jsxs("div", {
          className: "mmp-strategy",
          children: [
            jsxs("div", {
              className: "mmp-strategyRow",
              children: [
                jsx("span", { className: "mmp-strategyLabel", children: "分配策略" }),
                jsx("select", {
                  className: "mmp-select",
                  value: state.strategy,
                  disabled: listDisabled,
                  "aria-label": "分配策略",
                  "data-mmp-strategy": state.strategy,
                  onChange: function (event) { props.setStrategy(event.currentTarget.value); },
                  children: state.strategyOptions.map(function (option) {
                    return jsx("option", { value: option.value, children: option.label }, option.value);
                  })
                })
              ]
            }),
            state.strategy === "balanced"
              ? jsx("div", {
                className: "mmp-hint",
                "data-mmp-strategy-hint": true,
                children: "均衡分配不使用优先级"
              })
              : state.strategy === "tier-balanced"
                ? jsx("div", {
                  className: "mmp-hint",
                  "data-mmp-strategy-hint": true,
                  children: "同级组相同的候选之间均衡分派，组间仍按优先级"
                })
                : null
          ]
        }, "strategy"));

        children.push(jsxs("div", {
          className: "mmp-sec",
          children: [
            jsxs("div", {
              className: "mmp-secTitle",
              children: [
                "候选模型",
                jsx("span", {
                  "data-mmp-count": state.selectedCount + "/" + state.totalCount,
                  children: state.selectedCount + " / " + state.totalCount
                })
              ]
            }),
            jsx("button", {
              type: "button",
              className: "mmp-link",
              disabled: listDisabled || state.selectedCount === 0,
              onClick: props.clearSelected,
              children: "清空已选"
            })
          ]
        }, "section"));

        children.push(jsx("div", {
          className: "mmp-groups" + (state.enabled ? "" : " off"),
          "data-mmp-groups": state.enabled ? "on" : "off",
          children: listChildren
        }, "groups"));

        if (state.failed) {
          children.push(jsx("p", {
            className: "mmp-failed",
            children: "保存失败，请检查填写内容后重试。"
          }, "failed"));
        }

        children.push(jsxs("div", {
          className: "mmp-foot",
          children: [
            jsx("div", {
              className: "mmp-summary",
              "data-mmp-summary": true,
              children: state.summary
            }),
            jsxs("div", {
              className: "mmp-actions",
              children: [
                jsx("button", {
                  type: "button",
                  className: "mmp-ghost",
                  "data-mmp-discard": true,
                  disabled: state.saving || !state.dirty,
                  onClick: props.discard,
                  children: "放弃更改"
                }),
                jsx("button", {
                  type: "button",
                  className: "mmp-primary",
                  "data-mmp-save": true,
                  disabled: !state.canSave,
                  onClick: props.save,
                  children: state.saving ? "保存中…" : "保存"
                })
              ]
            })
          ]
        }, "foot"));

        return jsxs("section", {
          className: "mmp-panel",
          "data-main-model-pool-settings": true,
          children: children
        });
      }

      function registerSettings(ctx) {
        var scope = ctx.configForms.get(SETTINGS_NS);
        var controller = new ModelPoolController(scope, ctx);
        ctx.effect(function () { return function () { controller.dispose(); }; }, "main-model-pool: 配置表单");
        ctx.effect(function () {
          return ctx.configForms.whileServed([SETTINGS_NS], function () {
            return ctx.slots.inject("settings.section", function () {
              return ctx.slots.register({
                name: "settings.section",
                id: SETTINGS_NS,
                order: 82,
                label: "主会话模型池",
                inject: function () { return controller.inject(); }
              }, MainModelPoolSettings);
            });
          });
        }, "main-model-pool: 设置页入口");
      }

      function apply(ctx) {
        registerSettings(ctx);
      }

      exports.apply = apply;
      // remote / remote.session 是 0.2.2 读模型目录（ctx.remote.session.modelCatalog）的前置：
      // 不声明会抛 cannot get property "remote" without inject，整个条目 boot 失败。
      // 0.3.0 的 `remote.models` 是另一个服务（名字带点的独立服务），**故意不写进 inject**：
      // 0.2.2 上它不存在，写进去会让 fiber 永久 PENDING、插件静默不挂载。
      // 它在 loadCatalog 里经 ctx.get("remote.models") 探测，见 resolveModelCatalog。
      exports.inject = ["slots", "remote", "remote.session", "configForms"];

      // 无 DOM 依赖的测试出口。
      exports.__test = {
        SETTINGS_NS: SETTINGS_NS,
        DEFAULT_MAX_CONCURRENT: DEFAULT_MAX_CONCURRENT,
        DEFAULT_WEIGHT: DEFAULT_WEIGHT,
        STRATEGY_OPTIONS: STRATEGY_OPTIONS,
        STRATEGY_VALUES: STRATEGY_VALUES,
        DEFAULT_STRATEGY: DEFAULT_STRATEGY,
        CATALOG_REMOTE_EVENTS: CATALOG_REMOTE_EVENTS,
        normalizeStrategy: normalizeStrategy,
        parsePositiveInt: parsePositiveInt,
        parseNonNegativeInt: parseNonNegativeInt,
        poolKey: poolKey,
        parsePoolKey: parsePoolKey,
        normalizePools: normalizePools,
        ModelPoolController: ModelPoolController,
        MainModelPoolSettings: MainModelPoolSettings
      };
      return module.exports;
    }
  });
})();
