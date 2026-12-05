// 模型目录事件推送刷新：订阅清单、generation 乱序保护、刷新期保留旧目录、
// 连接换代清缓存与 dispose 摘订阅。
//
// client.js 是手写 ModuleLoader 客户端：用最小 window / require 桩接住
// __ModuleLoader__.load 的工厂函数，再从 exports.__test 里拿控制器直接驱动。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CLIENT_PATH = fileURLToPath(new URL("../client.js", import.meta.url));

/**
 * 最小 SettingsFormModel 桩：控制器只用到 actions / bind / field / shell / dispose。
 */
class FakeSettingsFormModel {
  constructor(scope, specs) {
    this.scope = scope;
    this.specs = specs;
    this.disposed = false;
    this.texts = {
      enabled: "true",
      strategy: "strict-priority",
      teamOnNewSession: "false",
      pools: "[]"
    };
  }

  actions() {
    const self = this;
    return {
      edit(field, text) {
        self.texts[field] = text;
      },
      resetField() {},
      discard() {}
    };
  }

  bind() {
    return { set() {} };
  }

  field(name) {
    return { text: this.texts[name] };
  }

  shell() {
    return { dirty: false, failed: false };
  }

  dispose() {
    this.disposed = true;
  }
}

/**
 * 加载 client.js，返回 exports（含 __test）。
 * @returns {object} 客户端导出。
 */
function loadTestExports() {
  let definition;
  const windowStub = {
    __ModuleLoader__: {
      load(input) {
        definition = input;
      }
    }
  };
  const source = readFileSync(CLIENT_PATH, "utf8");
  new Function("window", "document", source)(windowStub, undefined);
  assert.equal(typeof definition, "object");
  assert.equal(typeof definition.factory, "function");
  const requireStub = (id) => {
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props })
      };
    }
    if (id === "@deepseek-ai/dsh-client-ui-primitives") {
      return { SettingsFormModel: FakeSettingsFormModel };
    }
    throw new Error("测试桩未提供的模块：" + id);
  };
  return definition.factory(requireStub);
}

const TEST = loadTestExports();

/**
 * 造一个可手动结算的 Promise。
 * @returns {{promise: Promise, resolve: Function, reject: Function}} 延迟对象。
 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 等一轮微任务 + setImmediate，让 then 回调全部落地。 */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

/** 编一个成功的目录响应。 */
function catalogResponse(groups) {
  return { ok: true, value: { groups, failures: [] } };
}

/** 编一个 provider 分组。 */
function catalogGroup(id, ...models) {
  return {
    id,
    name: id,
    models: models.map((model) => ({ id: model, name: model }))
  };
}

/** 造一个最小 settings scope 桩。 */
function stubScope() {
  return {
    getSnapshot: () => ({
      status: "ready",
      writable: true,
      revision: 1,
      value: {
        enabled: true,
        strategy: "strict-priority",
        teamOnNewSession: false,
        pools: []
      }
    }),
    subscribe: () => () => {},
    mutate: async () => true
  };
}

/** 注册一个处理器并返回摘除函数。 */
function addHandler(map, key, handler) {
  if (!map.has(key)) map.set(key, []);
  const list = map.get(key);
  list.push(handler);
  return () => {
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  };
}

/** 同步触发某个事件的全部处理器。 */
function fire(map, key) {
  const list = map.get(key) || [];
  for (const handler of [...list]) handler();
}

/**
 * 造一个最小 ctx 桩：remote.session.modelCatalog 返回可手动结算的 Promise，
 * remote.$on / ctx.on 记录处理器，effect 立即执行以模拟 cordis 的注入时机。
 */
function stubContext(options = {}) {
  const pending = [];
  const remoteHandlers = new Map();
  const localHandlers = new Map();
  const effects = [];
  const calls = { catalog: 0 };
  const scope = stubScope();
  const remoteThrows = options.remoteThrows === true;
  const remote = {
    session: {
      modelCatalog() {
        calls.catalog += 1;
        const item = deferred();
        pending.push(item);
        return item.promise;
      }
    },
    $on(key, handler) {
      if (remoteThrows) {
        throw new Error("client api: forwarded events require interactions=answer");
      }
      return addHandler(remoteHandlers, key, handler);
    }
  };
  const ctx = {
    remote,
    on(key, handler) {
      return addHandler(localHandlers, key, handler);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") effects.push(dispose);
    },
    configForms: {
      get: () => scope,
      whileServed: () => () => {}
    },
    slots: {
      inject: () => () => {},
      register: () => ({})
    }
  };
  return {
    ctx,
    scope,
    effects,
    calls,
    pending,
    remoteHandlers,
    localHandlers,
    resolve(index, response) {
      pending[index].resolve(response);
    },
    reject(index, error) {
      pending[index].reject(error);
    },
    fireRemote(key) {
      fire(remoteHandlers, key);
    },
    fireLocal(key) {
      fire(localHandlers, key);
    },
    remoteCount(key) {
      return (remoteHandlers.get(key) || []).length;
    },
    localCount(key) {
      return (localHandlers.get(key) || []).length;
    }
  };
}

/** 直接构造控制器（不经过设置页注册）。 */
function newController(options = {}) {
  const context = stubContext(options);
  const controller = new TEST.__test.ModelPoolController(context.scope, context.ctx);
  return { context, controller };
}

test("llm/models-updated 推送后重新拉取模型目录", async () => {
  const { context, controller } = newController();
  assert.equal(context.calls.catalog, 1, "构造时拉一次首屏目录");
  context.fireRemote("llm/models-updated");
  assert.equal(context.calls.catalog, 2, "事件推送后应再拉一次");
  context.resolve(1, catalogResponse([catalogGroup("provider-a", "model-new")]));
  await flush();
  assert.equal(controller.catalogStatus, "ready");
  assert.equal(controller.catalogGroups[0].models[0].id, "model-new");
  controller.dispose();
});

// 六种事件参数化：五个 remote 转发事件 + 一个本地连接换代事件。
const CATALOG_EVENTS = [
  ...TEST.__test.CATALOG_REMOTE_EVENTS.map((key) => ({ key, channel: "remote" })),
  { key: "connection/reset", channel: "local" }
];

test("订阅清单覆盖全部六种事件", () => {
  assert.equal(CATALOG_EVENTS.length, 6);
  assert.deepEqual(
    TEST.__test.CATALOG_REMOTE_EVENTS,
    [
      "llm/models-updated",
      "llm/adapters-updated",
      "settings/document-updated",
      "credentials/record-updated",
      "credentials/reference-updated"
    ]
  );
});

for (const event of CATALOG_EVENTS) {
  test(`${event.key} 推送后重新拉取模型目录`, () => {
    const { context, controller } = newController();
    assert.equal(context.calls.catalog, 1);
    if (event.channel === "remote") context.fireRemote(event.key);
    else context.fireLocal(event.key);
    assert.equal(context.calls.catalog, 2);
    controller.dispose();
  });
}

test("generation 乱序保护：先发后到的旧响应被丢弃", async () => {
  const { context, controller } = newController();
  context.resolve(0, catalogResponse([catalogGroup("provider-a", "initial")]));
  await flush();
  assert.equal(controller.catalogGroups[0].models[0].id, "initial");

  // 连发两次刷新：第 2、3 次请求同时在飞。
  context.fireRemote("llm/models-updated");
  context.fireRemote("llm/adapters-updated");
  assert.equal(context.calls.catalog, 3);
  assert.equal(controller.catalogStatus, "loading");

  // 新请求先回：生效。
  context.resolve(2, catalogResponse([catalogGroup("provider-a", "newest")]));
  await flush();
  assert.equal(controller.catalogGroups[0].models[0].id, "newest");

  // 旧请求后到：generation 已推进，必须整份丢弃，不能覆盖 newest。
  context.resolve(1, catalogResponse([catalogGroup("provider-a", "stale")]));
  await flush();
  assert.equal(controller.catalogGroups[0].models[0].id, "newest");
  assert.equal(controller.catalogStatus, "ready");

  // 旧请求后到的失败响应同样不能把 ready 改成 error。
  context.fireRemote("settings/document-updated");
  context.fireRemote("credentials/record-updated");
  context.resolve(4, catalogResponse([catalogGroup("provider-a", "newer")]));
  await flush();
  context.reject(3, new Error("旧请求失败"));
  await flush();
  assert.equal(controller.catalogStatus, "ready");
  assert.equal(controller.catalogGroups[0].models[0].id, "newer");
  controller.dispose();
});

test("刷新期间保留上一份目录，列表不闪空", async () => {
  const { context, controller } = newController();
  context.resolve(0, catalogResponse([catalogGroup("provider-a", "kept")]));
  await flush();
  const before = controller.catalogGroups;

  context.fireRemote("credentials/reference-updated");
  assert.equal(controller.catalogStatus, "loading");
  assert.equal(controller.catalogGroups, before, "刷新期间不得替换目录数组");
  assert.equal(controller.catalogGroups[0].models[0].id, "kept");

  // 刷新失败也保留旧目录，只写错误状态。
  context.reject(1, new Error("boom"));
  await flush();
  assert.equal(controller.catalogStatus, "error");
  assert.equal(controller.catalogGroups, before);
  assert.equal(controller.catalogGroups[0].models[0].id, "kept");
  controller.dispose();
});

test("connection/reset 清空目录缓存但保留草稿", async () => {
  const { context, controller } = newController();
  context.resolve(0, catalogResponse([catalogGroup("provider-a", "model-a")]));
  await flush();

  controller.beginDraft();
  const key = TEST.__test.poolKey("provider-a", "model-a");
  controller.draft[key] = {
    provider: "provider-a",
    model: "model-a",
    limit: "2",
    weight: "5",
    peerGroup: "1"
  };
  const draftBefore = controller.draft;

  context.fireLocal("connection/reset");
  assert.deepEqual(controller.catalogGroups, []);
  assert.equal(controller.catalogStatus, "loading");
  assert.equal(context.calls.catalog, 2, "换代后应重新拉取");
  assert.equal(controller.draft, draftBefore, "草稿不得被换代清掉");
  assert.deepEqual(controller.draft[key], {
    provider: "provider-a",
    model: "model-a",
    limit: "2",
    weight: "5",
    peerGroup: "1"
  });
  controller.dispose();
});

test("订阅抛异常时设置页不崩，降级为手动重试", () => {
  const { context, controller } = newController({ remoteThrows: true });
  assert.equal(context.calls.catalog, 1, "首屏目录照常拉取");
  assert.equal(context.remoteHandlers.size, 0);
  assert.equal(context.localCount("connection/reset"), 1, "本地订阅不受 remote 抛错影响");

  // 整条 apply 注册链路（设置页构造）也不抛。
  const applied = stubContext({ remoteThrows: true });
  assert.doesNotThrow(() => {
    TEST.apply(applied.ctx);
  });
  assert.equal(applied.effects.length, 2, "控制器销毁与设置页入口两个 effect 都注册成功");
  assert.equal(applied.calls.catalog, 1);

  // 手动重试仍走同一条刷新路径。
  controller.inject().retryCatalog();
  assert.equal(context.calls.catalog, 2);

  controller.dispose();
  for (const dispose of applied.effects) dispose();
});

test("dispose 后事件不再触发刷新", () => {
  const { context, controller } = newController();
  controller.dispose();
  assert.equal(controller.form.disposed, true);
  const before = context.calls.catalog;

  context.fireRemote("llm/models-updated");
  context.fireRemote("credentials/reference-updated");
  context.fireLocal("connection/reset");

  assert.equal(context.calls.catalog, before, "dispose 后不得再发目录请求");
  assert.equal(context.remoteCount("llm/models-updated"), 0);
  assert.equal(context.localCount("connection/reset"), 0);
});
