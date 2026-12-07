import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createConnectionMetrics } from '../lib/connection-metrics.js';

function createFakeMetrics() {
  const releases = [];
  return {
    releases,
    recordRelease(key, reason) { releases.push({ key, reason }); },
    recordProvision() {},
    recordProvisionLoader() {},
    monotonicNow: () => performance.now(),
  };
}

/**
 * 同时挂上 session-injection 与 lazy-spawn 的最小宿主：两者按 lib/index.js 的
 * 方式接线（激活项消失 → releaseIfIdle），并暴露可控的「在途调用数」。
 */
function createHarness({
  records,
  initialTools = [],
  idleGraceMs = 8,
  idleTtlMs = 0,
  provisionImpl,
  disableImpl,
  hasAlwaysToolOverride,
  isEligibleAtStartup,
  isGovernedByScope,
  inFlight = new Map(),
  metrics = createFakeMetrics(),
  now,
} = {}) {
  const toolNames = new Set(initialTools);
  const restrictions = new Map();
  const agentHandlers = new Map();
  const agents = [];

  function makeAgent(id) {
    const agent = {
      id,
      ctx: {
        tools: {
          restrict({ deny }) {
            restrictions.set(id, deny);
            return () => restrictions.delete(id);
          },
        },
      },
    };
    agents.push(agent);
    return agent;
  }

  const agentA = makeAgent('agent_a');
  const agentB = makeAgent('agent_b');
  const agentsSvc = { list: () => [...agents], get: (id) => agents.find((agent) => agent.id === id) };
  const toolsSvc = {
    definitions: () => [...toolNames].map((name) => ({ name })),
    guard: () => () => {},
    restrict: () => () => {},
  };
  const mounted = { cleanups: [] };
  const ctx = {
    tools: toolsSvc,
    on(name, handler) {
      agentHandlers.set(`ctx:${name}`, handler);
      return () => agentHandlers.delete(`ctx:${name}`);
    },
    inject(deps, cb) {
      const scope = {
        effect: (fn) => {
          const cleanup = fn();
          if (typeof cleanup === 'function') mounted.cleanups.push(cleanup);
          return cleanup;
        },
        on: (name, handler) => {
          agentHandlers.set(name, handler);
          return () => agentHandlers.delete(name);
        },
      };
      if (deps.includes('agents')) scope.agents = agentsSvc;
      if (deps.includes('tools')) scope.tools = toolsSvc;
      cb(scope);
      return () => { for (const fn of mounted.cleanups) fn(); };
    },
  };

  let controller = null;
  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
    now,
    // lib/index.js 的接线方式：激活项没了就复查该连接的进程引用。
    onActivationsRemoved: (connectionKeys) => {
      for (const key of connectionKeys) {
        const record = records.find((candidate) => candidate.key === key);
        if (record) void controller?.releaseIfIdle(record, { deferIfProvisioning: true });
      }
    },
  });
  sessionInjection.mountAgents({
    agents: agentsSvc,
    on: (name, handler) => {
      agentHandlers.set(name, handler);
      return () => agentHandlers.delete(name);
    },
  });

  const provisionedCalls = [];
  const disabledCalls = [];
  const dormantEvents = [];
  controller = createLazySpawnController(ctx, {
    provision: async (record, opts) => {
      provisionedCalls.push({ key: record.key, opts });
      if (provisionImpl) return provisionImpl(record, toolNames);
      toolNames.add(`mcp__${record.serverName}__ping`);
    },
    disable: async (record) => {
      disabledCalls.push(record.key);
      if (disableImpl) return disableImpl(record, toolNames);
      for (const name of [...toolNames]) {
        if (name.startsWith(`mcp__${record.serverName}__`)) toolNames.delete(name);
      }
    },
    sessionInjection,
    getRecord: (key) => records.find((candidate) => candidate.key === key) ?? null,
    getInFlightCount: (key) => inFlight.get(key) ?? 0,
    onDormant: async (record) => { dormantEvents.push(record.key); },
    hasAlwaysToolOverride: hasAlwaysToolOverride ?? (() => false),
    ...(isEligibleAtStartup ? { isEligibleAtStartup } : {}),
    ...(isGovernedByScope ? { isGovernedByScope } : {}),
    idleGraceMs,
    idleTtlMs,
    pollIntervalMs: 5,
    requestTimeoutMs: 300,
    metrics,
    logger: { warn() {}, info() {} },
  });

  return {
    agentA,
    agentB,
    agents,
    agentsSvc,
    toolNames,
    sessionInjection,
    controller,
    provisionedCalls,
    disabledCalls,
    dormantEvents,
    agentHandlers,
    restrictions,
    metrics,
    dispose() {
      controller.dispose();
      sessionInjection.dispose();
    },
  };
}

const sessionRecord = (over = {}) => ({
  key: 'k-session', serverName: 'sess_srv', injectionMode: 'session', enabled: true, transport: 'streamable-http', ...over,
});
const alwaysRecord = (over = {}) => ({
  key: 'k-always', serverName: 'always_srv', injectionMode: 'always', enabled: true, transport: 'stdio', ...over,
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function activate(h, agent, record, { publicNames, ttlMinutes } = {}) {
  return h.sessionInjection.activate(agent, {
    connectionKey: record.key,
    publicNames: publicNames ?? [`mcp__${record.serverName}__ping`],
    expectedRevision: h.sessionInjection.status(agent).revision,
    confirmed: true,
    ...(ttlMinutes === undefined ? {} : { ttlMinutes }),
  });
}

/* ───────────── 一、session 模式回收缺口 ───────────── */

test('session: deactivate 释放仍在运行的进程（无引用后按 grace 回收）', async () => {
  const rec = sessionRecord();
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'] });
  try {
    activate(h, h.agentA, rec);
    assert.equal(h.controller.isDormant(rec), false);

    h.sessionInjection.deactivate(h.agentA, {
      expectedRevision: h.sessionInjection.status(h.agentA).revision,
      connectionKey: rec.key,
    });

    await wait(40);
    assert.deepEqual(h.disabledCalls, ['k-session']);
    assert.equal(h.controller.isDormant(rec), true);
    assert.deepEqual(h.dormantEvents, ['k-session']);
  } finally {
    h.dispose();
  }
});

test('session: 另一个会话仍持有激活时不释放，最后一个会话撤销后才释放', async () => {
  const rec = sessionRecord();
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'] });
  try {
    activate(h, h.agentA, rec);
    activate(h, h.agentB, rec);

    h.sessionInjection.deactivate(h.agentA, {
      expectedRevision: h.sessionInjection.status(h.agentA).revision,
      connectionKey: rec.key,
    });
    await wait(40);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);

    h.sessionInjection.deactivate(h.agentB, {
      expectedRevision: h.sessionInjection.status(h.agentB).revision,
      connectionKey: rec.key,
    });
    await wait(40);
    assert.deepEqual(h.disabledCalls, ['k-session']);
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('session: ttlMinutes 到期后释放进程，且不再出现在 active 里', async () => {
  let clock = 1_000_000;
  const rec = sessionRecord();
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'], now: () => clock });
  try {
    activate(h, h.agentA, rec, { ttlMinutes: 1 });
    assert.equal(h.sessionInjection.status(h.agentA).activeCount, 1);

    clock += 61_000;
    // 读取状态即触发过期清理，与 scheduleExpiry 到期后的 refresh 走同一条路径。
    assert.equal(h.sessionInjection.status(h.agentA).activeCount, 0);

    await wait(40);
    assert.deepEqual(h.disabledCalls, ['k-session']);
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('session: agent/disposed 后释放进程（最后一个会话退出不留残留）', async () => {
  const rec = sessionRecord();
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'] });
  try {
    activate(h, h.agentA, rec);
    const onDisposed = h.agentHandlers.get('agent/disposed');
    assert.equal(typeof onDisposed, 'function');
    onDisposed({ agent: h.agentA });
    h.agents.length = 0;
    h.agents.push(h.agentB);

    await wait(40);
    assert.deepEqual(h.disabledCalls, ['k-session']);
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

/* ───────────── 一、在途调用硬保护 ───────────── */

test('in-flight: 有在途调用时绝不 disable，结算归零后自动完成释放', async () => {
  const rec = sessionRecord();
  const inFlight = new Map([[rec.key, 1]]);
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'], inFlight });
  try {
    const deferred = await h.controller.releaseIfIdle(rec, { immediate: true });
    assert.deepEqual(deferred, { released: false, reason: 'inflight', inFlight: 1 });
    assert.deepEqual(h.disabledCalls, []);
    assert.ok(
      h.metrics.releases.some((item) => item.key === rec.key && item.reason === 'inflight-call'),
      'in-flight 暂缓必须记 inflight-call',
    );

    // 仍在途：复查也不动手
    const stillBusy = await h.controller.notifyCallSettled(rec);
    assert.equal(stillBusy.reason, 'inflight');
    assert.deepEqual(h.disabledCalls, []);

    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, true);
    assert.deepEqual(h.disabledCalls, ['k-session']);
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('in-flight: grace 计时器到期时若有在途调用同样只暂缓，不截断', async () => {
  const rec = sessionRecord();
  const inFlight = new Map();
  const h = createHarness({ records: [rec], initialTools: ['mcp__sess_srv__ping'], idleGraceMs: 10, inFlight });
  try {
    activate(h, h.agentA, rec);
    h.sessionInjection.deactivate(h.agentA, {
      expectedRevision: h.sessionInjection.status(h.agentA).revision,
      connectionKey: rec.key,
    });
    inFlight.set(rec.key, 2);
    await wait(40);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);

    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, true);
    assert.deepEqual(h.disabledCalls, ['k-session']);
  } finally {
    h.dispose();
  }
});

/* ───────────── 二、always 空闲 TTL ───────────── */

test('idle-ttl: always 连接在 TTL 到期且无在途调用时自动释放并标记休眠', async () => {
  const rec = alwaysRecord();
  const h = createHarness({ records: [rec], idleTtlMs: 25 });
  try {
    const provisioned = await h.controller.ensureProvisioned(rec);
    assert.equal(provisioned.provisioned, true);
    assert.equal(h.controller.isDormant(rec), false);
    assert.equal(h.controller.isIdleDormant(rec), false);

    await wait(60);
    assert.deepEqual(h.disabledCalls, ['k-always']);
    assert.equal(h.controller.isDormant(rec), true);
    assert.equal(h.controller.isIdleDormant(rec), true);
    assert.deepEqual(h.dormantEvents, ['k-always']);
    assert.ok(
      h.metrics.releases.some((item) => item.key === rec.key && item.reason === 'idle-ttl'),
      'TTL 释放必须记 idle-ttl',
    );
  } finally {
    h.dispose();
  }
});

test('idle-ttl: 有工具调用时（在途或在计时窗口内）不误释放', async () => {
  const rec = alwaysRecord();
  const inFlight = new Map();
  const h = createHarness({ records: [rec], idleTtlMs: 25, inFlight });
  try {
    await h.controller.ensureProvisioned(rec);

    // 调用开始：暂停计时
    h.controller.suspendActivity(rec);
    inFlight.set(rec.key, 1);
    await wait(60);
    assert.deepEqual(h.disabledCalls, [], '在途调用期间不得释放');

    // 结算：重新开始计时，不会立刻释放
    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, false);
    await wait(10);
    assert.deepEqual(h.disabledCalls, []);

    // 新计时窗口到期后才释放
    await wait(60);
    assert.deepEqual(h.disabledCalls, ['k-always']);
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('idle-ttl: TTL 到期瞬间仍有在途调用，则结算后才释放', async () => {
  const rec = alwaysRecord();
  const inFlight = new Map();
  const h = createHarness({ records: [rec], idleTtlMs: 20, inFlight });
  try {
    await h.controller.ensureProvisioned(rec);
    inFlight.set(rec.key, 1);
    await wait(50);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);

    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, true);
    assert.equal(settled.reason, 'idle-ttl');
    assert.deepEqual(h.disabledCalls, ['k-always']);
    assert.equal(h.controller.isIdleDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('idle-ttl: idleTtlMs <= 0 时不启动回收，always 仍是常驻语义', async () => {
  const rec = alwaysRecord();
  const h = createHarness({ records: [rec], idleTtlMs: 0 });
  try {
    await h.controller.ensureProvisioned(rec);
    await wait(60);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);
    const released = await h.controller.releaseIfIdle(rec, { immediate: true });
    assert.deepEqual(released, { released: false, reason: 'always' });
  } finally {
    h.dispose();
  }
});

test('idle-ttl: 单工具 always 覆写锁住连接时不做 TTL 回收', async () => {
  const rec = alwaysRecord();
  let locked = true;
  const h = createHarness({ records: [rec], idleTtlMs: 20, hasAlwaysToolOverride: () => locked });
  try {
    // 覆写从供给那一刻就存在：不启动计时器，也不产生到期释放。
    await h.controller.ensureProvisioned(rec);
    await wait(50);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);

    // 计时窗口内新增覆写：到期时被锁住，只记原因、不释放。
    locked = false;
    h.controller.touchActivity(rec);
    locked = true;
    await wait(50);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);
    assert.ok(
      h.metrics.releases.some((item) => item.key === rec.key && item.reason === 'always-tool-override'),
      '被覆写锁住的到期必须记 always-tool-override',
    );
  } finally {
    h.dispose();
  }
});

test('idle-ttl: session 连接不参与空闲 TTL（只走引用计数）', async () => {
  const rec = sessionRecord();
  const h = createHarness({ records: [rec], idleTtlMs: 20 });
  try {
    await h.controller.ensureProvisioned(rec);
    await wait(50);
    assert.deepEqual(h.disabledCalls, []);
    assert.equal(h.controller.isDormant(rec), false);
  } finally {
    h.dispose();
  }
});

test('idle-ttl: 唤醒后清休眠标记并重置计时，下一轮空闲再回收', async () => {
  const rec = alwaysRecord();
  const h = createHarness({ records: [rec], idleTtlMs: 25 });
  try {
    await h.controller.ensureProvisioned(rec);
    await wait(60);
    assert.equal(h.controller.isIdleDormant(rec), true);

    const woken = await h.controller.ensureProvisioned(rec);
    assert.equal(woken.provisioned, true);
    assert.equal(h.controller.isDormant(rec), false);
    assert.equal(h.controller.isIdleDormant(rec), false);

    await wait(10);
    assert.deepEqual(h.disabledCalls, ['k-always'], '唤醒后不应立刻再次释放');

    await wait(60);
    assert.deepEqual(h.disabledCalls, ['k-always', 'k-always']);
    assert.equal(h.controller.isIdleDormant(rec), true);
  } finally {
    h.dispose();
  }
});

/* ───────────── 指标探针 ───────────── */

test('connection-metrics: getInFlightCount 是 O(1) 只读探针，未知键返回 0', () => {
  const collector = createConnectionMetrics();
  assert.equal(collector.getInFlightCount('unknown'), 0);
  collector.recordCallStart('conn');
  collector.recordCallStart('conn');
  assert.equal(collector.getInFlightCount('conn'), 2);
  collector.recordCallEnd('conn');
  assert.equal(collector.getInFlightCount('conn'), 1);
  collector.recordCallEnd('conn');
  collector.recordCallEnd('conn');
  assert.equal(collector.getInFlightCount('conn'), 0);
  assert.equal(collector.getInFlightCount(''), 0);
  assert.equal(collector.getInFlightCount(null), 0);
  collector.seal();
  assert.equal(collector.getInFlightCount('conn'), 0);
});

/* ───────────── 审阅 P1/P2 边界回归 ───────────── */

test('concurrency: 并发触发立即释放（含异步 disable）时只调用一次 disable', async () => {
  const rec = sessionRecord();
  let resolveDisable;
  const disableStarted = [];
  const h = createHarness({
    records: [rec],
    disableImpl: () => new Promise((resolve) => {
      disableStarted.push(rec.key);
      resolveDisable = resolve;
    }),
  });
  try {
    await h.controller.ensureProvisioned(rec);
    const p1 = h.controller.releaseIfIdle(rec, { immediate: true, reason: 'disposed' });
    const p2 = h.controller.releaseIfIdle(rec, { immediate: true, reason: 'disposed' });
    await wait(10);
    assert.equal(disableStarted.length, 1, '并发释放只能启动一次 disable');
    resolveDisable();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.released, true);
    assert.equal(r2.released, false);
    assert.equal(r2.reason, 'already-dormant');
    assert.deepEqual(h.disabledCalls, ['k-session']);
  } finally {
    h.dispose();
  }
});

test('concurrency: 供给在途期间收到 releaseIfIdle，供给完成后补做释放', async () => {
  const rec = sessionRecord();
  let releaseProvision;
  const h = createHarness({
    records: [rec],
    provisionImpl: (record, toolNames) => new Promise((resolve) => {
      releaseProvision = () => {
        toolNames.add(`mcp__${record.serverName}__ping`);
        resolve();
      };
    }),
  });
  try {
    const provPromise = h.controller.ensureProvisioned(rec);
    await wait(10);
    const earlyRel = await h.controller.releaseIfIdle(rec, {
      immediate: true,
      reason: 'disposed',
      deferIfProvisioning: true,
    });
    assert.deepEqual(earlyRel, { released: false, reason: 'inflight' });
    assert.deepEqual(h.disabledCalls, []);

    releaseProvision();
    await provPromise;
    await wait(25);
    assert.deepEqual(h.disabledCalls, ['k-session'], '供给完成后必须兑现待处理释放');
    assert.equal(h.controller.isDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('in-flight + epoch: 暂缓期间新会话落入受管 always 工作区，结算后复验资格并放弃释放', async () => {
  const rec = alwaysRecord();
  let eligible = true;
  const inFlight = new Map();
  const h = createHarness({
    records: [rec],
    inFlight,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => eligible,
  });
  try {
    assert.equal(h.controller.shouldProvisionAtStartup(rec), true);
    await h.controller.ensureProvisioned(rec);
    assert.equal(h.controller.isDeferred(rec), true);

    eligible = false;
    inFlight.set(rec.key, 1);
    const deferred = await h.controller.releaseIfIdle(rec, { immediate: true, reason: 'disposed' });
    assert.equal(deferred.released, false);
    assert.equal(deferred.reason, 'inflight');

    // 在途调用结束前，新会话进入该连接绑定的工作区
    eligible = true;
    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, false);
    assert.deepEqual(h.disabledCalls, [], '已有新会话命中工作区时不得继续 disable');
    assert.equal(h.controller.isDormant(rec), false);
  } finally {
    h.dispose();
  }
});

test('in-flight + epoch: always->session 模式切换取消旧 TTL，不被过期定时器覆盖为 idle-ttl', async () => {
  const records = [alwaysRecord()];
  const inFlight = new Map();
  const h = createHarness({ records, inFlight, idleTtlMs: 30, idleGraceMs: 5 });
  try {
    await h.controller.ensureProvisioned(records[0]);
    inFlight.set('k-always', 1);

    // 切为 session：旧的 always TTL 必须立刻失效，且 session 释放因在途挂起
    records[0] = { ...records[0], injectionMode: 'session' };
    const modeRes = await h.controller.onModeChanged(records[0]);
    assert.equal(modeRes.reason, 'inflight');

    // 等过原 always TTL（30ms）：旧定时器绝不能把待释放原因覆盖成 idle-ttl
    await wait(50);
    assert.deepEqual(h.disabledCalls, []);

    inFlight.set('k-always', 0);
    const settled = await h.controller.notifyCallSettled(records[0]);
    assert.equal(settled.released, true);
    assert.deepEqual(h.disabledCalls, ['k-always']);
  } finally {
    h.dispose();
  }
});

test('idle-ttl: reconcileActivity 在取消最后一个单工具覆写后重启 always 空闲计时', async () => {
  const rec = alwaysRecord();
  let locked = true;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 25,
    hasAlwaysToolOverride: () => locked,
  });
  try {
    await h.controller.ensureProvisioned(rec);
    await wait(45);
    assert.deepEqual(h.disabledCalls, []);

    locked = false;
    h.controller.reconcileActivity(rec);
    await wait(55);
    assert.deepEqual(h.disabledCalls, ['k-always']);
    assert.equal(h.controller.isIdleDormant(rec), true);
  } finally {
    h.dispose();
  }
});

test('concurrency: grace releaseIfIdle 撞上供给在途时暂缓，供给收尾后按 grace 释放且不被同代次降级', async () => {
  const rec = sessionRecord();
  let releaseProvision;
  const h = createHarness({
    records: [rec],
    idleGraceMs: 25,
    provisionImpl: (record, toolNames) => new Promise((resolve) => {
      releaseProvision = () => {
        toolNames.add(`mcp__${record.serverName}__ping`);
        resolve();
      };
    }),
  });
  try {
    const provPromise = h.controller.ensureProvisioned(rec);
    await wait(10);

    // 1. 非 immediate（grace）入口撞上供给在途，不能因为 markProvisioned 清 timer 而漏释。
    const graceRes = await h.controller.releaseIfIdle(rec, {
      immediate: false,
      reason: 'deactivate',
      deferIfProvisioning: true,
    });
    assert.deepEqual(graceRes, { released: false, reason: 'inflight' });

    releaseProvision();
    await provPromise;
    assert.deepEqual(h.disabledCalls, [], 'grace 窗口内尚不应立即 disable');

    await wait(50);
    assert.deepEqual(h.disabledCalls, ['k-session'], 'grace 到期后必须释放');
    assert.equal(h.controller.isDormant(rec), true);

    // 2. 再次供给期间先收到 immediate:true，再收到 grace(immediate:false)，不能被降级。
    let releaseSecond;
    const rec2 = sessionRecord({ key: 'k-session-2', serverName: 'srv2' });
    const h2 = createHarness({
      records: [rec2],
      idleGraceMs: 500,
      provisionImpl: (record, toolNames) => new Promise((resolve) => {
        releaseSecond = () => {
          toolNames.add(`mcp__${record.serverName}__ping`);
          resolve();
        };
      }),
    });
    try {
      const p2 = h2.controller.ensureProvisioned(rec2);
      await wait(10);
      await h2.controller.releaseIfIdle(rec2, { immediate: true, reason: 'disposed', deferIfProvisioning: true });
      await h2.controller.releaseIfIdle(rec2, { immediate: false, reason: 'deactivate', deferIfProvisioning: true });
      releaseSecond();
      await p2;
      await wait(25);
      assert.deepEqual(h2.disabledCalls, ['k-session-2'], 'immediate:true 待释放不得被同代次 grace 降级');
    } finally {
      h2.dispose();
    }
  } finally {
    h.dispose();
  }
});

test('external-provision: beginExternalProvision 等待在途 disable 完成，且期间退场释放被暂缓并兑现', async () => {
  const rec = alwaysRecord();
  let finishDisable;
  let eligible = true;
  const order = [];
  const h = createHarness({
    records: [rec],
    idleTtlMs: 20,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => eligible,
    disableImpl: () => new Promise((resolve) => {
      order.push('disable:start');
      finishDisable = () => {
        order.push('disable:end');
        resolve();
      };
    }),
  });
  try {
    assert.equal(h.controller.shouldProvisionAtStartup(rec), true);
    await h.controller.ensureProvisioned(rec);
    eligible = false;
    // 等待旧 TTL 触发 disable（此时阻塞在 disableImpl）
    await wait(40);
    assert.deepEqual(order, ['disable:start']);

    // 外部重配开始：必须等待已进入的 disable 完成后才继续，防止与新供给并发操作 Host。
    let beganDone = false;
    const beginPromise = h.controller.beginExternalProvision(rec).then(() => {
      beganDone = true;
      order.push('external:began');
    });
    await wait(15);
    assert.equal(beganDone, false, '在途 disable 未完成前 beginExternalProvision 不应放行');

    finishDisable();
    await beginPromise;
    assert.deepEqual(order, ['disable:start', 'disable:end', 'external:began']);

    // 外部供给与持久化期间，退场释放命中 externalProvisions 暂缓，不得并发 disable。
    const relDuringExternal = await h.controller.releaseIfIdle(rec, {
      immediate: true,
      reason: 'disposed',
      deferIfProvisioning: true,
    });
    assert.deepEqual(relDuringExternal, { released: false, reason: 'inflight' });
    assert.equal(h.disabledCalls.length, 1);

    // 外部供给成功后 markActive({ preservePendingProvision: true }) + endExternalProvision({ flushRelease: true })
    h.controller.markActive(rec, { preservePendingProvision: true });
    h.controller.endExternalProvision(rec, { flushRelease: true });
    await wait(20);
    assert.equal(h.disabledCalls.length, 2, '外部供给结束后应兑现期间暂缓的退场释放');
  } finally {
    h.dispose();
  }
});

test('deleted-record: getRecord 返回 null 时不再回退旧对象启动 TTL 或释放', async () => {
  const records = [alwaysRecord()];
  const h = createHarness({ records, idleTtlMs: 25 });
  try {
    const stale = records[0];
    await h.controller.ensureProvisioned(stale);
    // 模拟连接已被删除
    records.length = 0;

    h.controller.touchActivity(stale);
    await wait(50);
    assert.deepEqual(h.disabledCalls, [], '已删除连接不得再因旧记录触发 TTL disable');

    const res = await h.controller.releaseIfIdle(stale, { immediate: true, reason: 'disposed' });
    assert.deepEqual(res, { released: false, reason: 'missing-record' });
  } finally {
    h.dispose();
  }
});

test('in-flight + epoch: always->session 切模式撞上 ensureProvisioned 在途，供给完成后自动释放', async () => {
  const records = [alwaysRecord()];
  let releaseProvision;
  const h = createHarness({
    records,
    provisionImpl: (record, toolNames) => new Promise((resolve) => {
      releaseProvision = () => {
        toolNames.add(`mcp__${record.serverName}__ping`);
        resolve();
      };
    }),
  });
  try {
    const provPromise = h.controller.ensureProvisioned(records[0]);
    await wait(10);

    records[0] = { ...records[0], injectionMode: 'session' };
    const modeRes = await h.controller.onModeChanged(records[0]);
    assert.equal(modeRes.reason, 'inflight');
    assert.deepEqual(h.disabledCalls, []);

    releaseProvision();
    await provPromise;
    await wait(25);
    assert.deepEqual(h.disabledCalls, ['k-always'], 'always->session 切模式撞上在途供给后必须补释');
    assert.equal(h.controller.isDormant(records[0]), true);
  } finally {
    h.dispose();
  }
});

test('concurrency: ensureProvisioned 与 beginExternalProvision / onModeChanged(always) 双向串行化，绝不并发写 Host', async () => {
  // 1. ensureProvisioned 先行在途，beginExternalProvision 必须等旧供给彻底收尾再继续
  const records = [alwaysRecord({ args: ['-e', 'old'] })];
  const order = [];
  let releaseOld;
  const h = createHarness({
    records,
    provisionImpl: (record, toolNames) => new Promise((resolve) => {
      const tag = record.args?.[1] ?? 'unknown';
      order.push(`provision:start:${tag}`);
      if (tag === 'old') {
        releaseOld = () => {
          toolNames.add(`mcp__${record.serverName}__ping`);
          order.push(`provision:end:${tag}`);
          resolve();
        };
      } else {
        order.push(`provision:end:${tag}`);
        resolve();
      }
    }),
  });
  try {
    const oldPromise = h.controller.ensureProvisioned(records[0]);
    await wait(10);
    assert.deepEqual(order, ['provision:start:old']);

    let externalReady = false;
    records[0] = alwaysRecord({ args: ['-e', 'new'] });
    const extPromise = h.controller.beginExternalProvision(records[0]).then(() => {
      externalReady = true;
      order.push('external:ready');
    });
    await wait(15);
    assert.equal(externalReady, false, 'ensureProvisioned 未结束前 beginExternalProvision 不得放行');

    // 2. beginExternalProvision 已占位期间，新来的 ensureProvisioned(旧记录) 必须等待外部屏障并重读新记录
    let lateWakeRes = null;
    const lateWakePromise = h.controller.ensureProvisioned(alwaysRecord({ args: ['-e', 'old'] })).then((res) => {
      lateWakeRes = res;
      order.push('late-wake:done');
    });

    releaseOld();
    await oldPromise;
    await extPromise;
    assert.equal(externalReady, true);
    assert.equal(lateWakeRes, null, '外部占位结束前 late ensureProvisioned 不得提前完成');

    h.controller.markActive(records[0], { preservePendingProvision: true });
    h.controller.endExternalProvision(records[0], { flushRelease: true });
    await lateWakePromise;
    assert.equal(lateWakeRes?.provisioned, false, '外部已完成供给后，late wake 应走已有工具快路而非拿旧记录重复 provision');
    assert.deepEqual(
      order.filter((item) => item.startsWith('provision:')),
      ['provision:start:old', 'provision:end:old'],
    );
  } finally {
    h.dispose();
  }

  // 3. session->always 模式切换撞上 ensureProvisioned 在途时，必须等旧供给完成再写新模式
  const modeRecs = [sessionRecord()];
  const modeOrder = [];
  let releaseSessProv;
  const h2 = createHarness({
    records: modeRecs,
    provisionImpl: (record, toolNames) => new Promise((resolve) => {
      const mode = record.injectionMode;
      modeOrder.push(`prov:start:${mode}`);
      if (mode === 'session') {
        releaseSessProv = () => {
          toolNames.add(`mcp__${record.serverName}__ping`);
          modeOrder.push(`prov:end:${mode}`);
          resolve();
        };
      } else {
        modeOrder.push(`prov:end:${mode}`);
        resolve();
      }
    }),
  });
  try {
    const sessProv = h2.controller.ensureProvisioned(modeRecs[0]);
    await wait(10);
    modeRecs[0] = { ...modeRecs[0], injectionMode: 'always' };
    const modeChangePromise = h2.controller.onModeChanged(modeRecs[0]);
    await wait(15);
    assert.deepEqual(modeOrder, ['prov:start:session'], '切往 always 不得与在途 session 供给并发');

    releaseSessProv();
    await sessProv;
    await modeChangePromise;
    assert.deepEqual(modeOrder, [
      'prov:start:session',
      'prov:end:session',
      'prov:start:always',
      'prov:end:always',
    ]);
  } finally {
    h2.dispose();
  }
});

test('batch-ttl: touchActivity 在 externalProvisions 期间不提前计时，endExternalProvision 后才开始完整 TTL', async () => {
  const rec = alwaysRecord();
  const h = createHarness({ records: [rec], idleTtlMs: 35 });
  try {
    await h.controller.beginExternalProvision(rec);
    h.controller.markActive(rec, { preservePendingProvision: true });
    // 模拟批量持久化后续条目耗时超过一条 TTL（60ms > 35ms）
    await wait(60);
    assert.deepEqual(h.disabledCalls, [], '外部占位期间 TTL 不应计时或跳过');

    h.controller.endExternalProvision(rec, { flushRelease: true });
    await wait(15);
    assert.deepEqual(h.disabledCalls, [], 'endExternalProvision 后应有完整 35ms TTL 窗口');

    await wait(45);
    assert.deepEqual(h.disabledCalls, ['k-always'], '完整 TTL 到期后必须释放');
  } finally {
    h.dispose();
  }
});

test('concurrency: 释放已在途 + ensureProvisioned 等待 + beginExternalProvision / onModeChanged(always) 三方竞态不活锁且不泄漏 inflight', async () => {
  // 1. beginExternalProvision 撞上「正在等 releaseQueues 的 ensureProvisioned」
  const records = [sessionRecord({ args: ['-e', 'old'] })];
  let finishDisable;
  const provCalls = [];
  const h = createHarness({
    records,
    disableImpl: () => new Promise((resolve) => {
      finishDisable = resolve;
    }),
    provisionImpl: (record, toolNames) => {
      provCalls.push(record.args?.[1] ?? '');
      toolNames.add(`mcp__${record.serverName}__ping`);
      return Promise.resolve();
    },
  });
  try {
    await h.controller.ensureProvisioned(records[0]);
    provCalls.length = 0;

    // 启动异步 disable（占住 releaseQueues）
    const relPromise = h.controller.releaseIfIdle(records[0], { immediate: true, reason: 'disposed' });
    await wait(10);
    assert.equal(typeof finishDisable, 'function');

    // 内部 ensureProvisioned 登记 inflight 并等待 releaseQueues
    const wakePromise = h.controller.ensureProvisioned(records[0]);
    await wait(10);
    assert.equal(h.controller.isProvisioning(records[0]), true);

    // 外部重配进入 beginExternalProvision 并等待 inflight 与 releaseQueues
    records[0] = sessionRecord({ args: ['-e', 'new'] });
    const extPromise = h.controller.beginExternalProvision(records[0]);
    await wait(10);

    // 完成 disable：ensureProvisioned 让出并清理 inflight，beginExternalProvision 顺利推进且绝不活锁
    finishDisable();
    const [relRes, wakeRes] = await Promise.race([
      Promise.all([relPromise, wakePromise, extPromise]).then(([r, w]) => [r, w]),
      wait(500).then(() => { throw new Error('3-way race livelocked'); }),
    ]);
    assert.equal(relRes.released, true);
    assert.equal(wakeRes?.superseded, true);
    assert.deepEqual(provCalls, [], '被外部重配抢占的内部供给不得拿旧记录调用 provision');

    h.controller.endExternalProvision(records[0], { flushRelease: false });
    assert.equal(h.controller.isProvisioning(records[0]), false, 'superseded 后不得泄漏 inflight');
  } finally {
    h.dispose();
  }

  // 2. onModeChanged(always) 同样走 beginExternalProvision，三方竞态不活锁
  const modeRecs = [sessionRecord()];
  let finishModeDisable;
  const modeProvCalls = [];
  const h2 = createHarness({
    records: modeRecs,
    disableImpl: () => new Promise((resolve) => {
      finishModeDisable = resolve;
    }),
    provisionImpl: (record, toolNames) => {
      modeProvCalls.push(record.injectionMode);
      toolNames.add(`mcp__${record.serverName}__ping`);
      return Promise.resolve();
    },
  });
  try {
    await h2.controller.ensureProvisioned(modeRecs[0]);
    modeProvCalls.length = 0;

    const relP = h2.controller.releaseIfIdle(modeRecs[0], { immediate: true, reason: 'disposed' });
    await wait(10);
    const wakeP = h2.controller.ensureProvisioned(modeRecs[0]);
    await wait(10);

    modeRecs[0] = { ...modeRecs[0], injectionMode: 'always' };
    const modeP = h2.controller.onModeChanged(modeRecs[0]);
    await wait(10);

    finishModeDisable();
    const [, wakeRes2, modeRes] = await Promise.race([
      Promise.all([relP, wakeP, modeP]),
      wait(500).then(() => { throw new Error('3-way onModeChanged livelocked'); }),
    ]);
    assert.equal(wakeRes2?.superseded, true);
    assert.equal(modeRes?.mode, 'always');
    assert.deepEqual(modeProvCalls, ['always'], '只有切模式后的 always 供给能执行');
    assert.equal(h2.controller.isProvisioning(modeRecs[0]), false);
  } finally {
    h2.dispose();
  }
});

test('concurrency: ensureProvisioned 等待 releaseQueues 后命中 skipped 分支时也必须清理 inflight', async () => {
  const records = [sessionRecord()];
  let finishDisable;
  const h = createHarness({
    records,
    disableImpl: () => new Promise((resolve) => {
      finishDisable = resolve;
    }),
  });
  try {
    await h.controller.ensureProvisioned(records[0]);
    const relP = h.controller.releaseIfIdle(records[0], { immediate: true, reason: 'disposed' });
    await wait(10);

    const wakeP = h.controller.ensureProvisioned(records[0]);
    await wait(10);
    assert.equal(h.controller.isProvisioning(records[0]), true);

    // 在 disable 完成前连接已被停用
    records[0] = { ...records[0], enabled: false };
    finishDisable();
    const [relRes, wakeRes] = await Promise.all([relP, wakeP]);
    assert.equal(relRes.released, true);
    assert.equal(wakeRes.skipped, true);
    assert.equal(h.controller.isProvisioning(records[0]), false, 'skipped 分支退出后不得残留 inflight');
  } finally {
    h.dispose();
  }
});

test('timeout: ensureProvisioned 挂起在 provision() 时按 timeoutMs 截断并释放 inflight，迟到完成时补做停用', async () => {
  const rec = alwaysRecord();
  let resolveHungProvision;
  const h = createHarness({
    records: [rec],
    provisionImpl: () => new Promise((resolve) => {
      resolveHungProvision = resolve;
    }),
  });
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => h.controller.ensureProvisioned(rec, { timeoutMs: 35 }),
      /Timed out after 35ms provisioning/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 300, `hung provision must fail near 35ms (elapsed=${elapsed}ms)`);
    assert.equal(h.controller.isProvisioning(rec), false, '超时后必须释放 inflight 以便后续重配进入');

    // 外部重配不再被永久卡死
    await Promise.race([
      h.controller.beginExternalProvision(rec),
      wait(200).then(() => { throw new Error('beginExternalProvision blocked by timed-out inflight'); }),
    ]);
    h.controller.endExternalProvision(rec, { flushRelease: false });

    // 被放弃的 provision 迟到完成时，若连接仍休眠应经 releaseQueues 补做 disable，且外部重配会等待这次 disable
    let finishLateDisable;
    const hLate = createHarness({
      records: [rec],
      provisionImpl: () => new Promise((resolve) => {
        resolveHungProvision = resolve;
      }),
      disableImpl: () => new Promise((resolve) => {
        finishLateDisable = resolve;
      }),
    });
    try {
      await assert.rejects(
        () => hLate.controller.ensureProvisioned(rec, { timeoutMs: 35 }),
        /Timed out after 35ms provisioning/,
      );
      resolveHungProvision();
      await wait(15);
      assert.equal(typeof finishLateDisable, 'function', '迟到补停用应已进入 disable');

      let extDone = false;
      const extAfterLate = hLate.controller.beginExternalProvision(rec).then(() => {
        extDone = true;
      });
      await wait(15);
      assert.equal(extDone, false, '迟到补停用未完成前，beginExternalProvision 不得并发进入');

      finishLateDisable();
      await extAfterLate;
      hLate.controller.endExternalProvision(rec, { flushRelease: false });
    } finally {
      hLate.dispose();
    }
  } finally {
    h.dispose();
  }
});

test('releasingReason and noteTurnActivity: expose in-flight idle-ttl disable and cancel pending idle-ttl on turn activity', async () => {
  const rec = alwaysRecord({ key: 'json-always-race', serverName: 'alwaysrace' });
  let releaseDisable = null;
  let disableCalls = 0;
  const inFlight = new Map();
  const h = createHarness({
    records: [rec],
    idleTtlMs: 40,
    inFlight,
    disableImpl: () => {
      disableCalls += 1;
      return new Promise((resolve) => {
        releaseDisable = resolve;
      });
    },
  });
  try {
    await h.controller.ensureProvisioned(rec);
    assert.equal(h.controller.releasingReason(rec), null);

    await wait(65);
    assert.equal(disableCalls, 1, 'idle-ttl should enter disable');
    assert.equal(typeof releaseDisable, 'function');
    assert.equal(h.controller.isDormant(rec), false, 'isDormant stays false until disable finishes');
    assert.equal(h.controller.releasingReason(rec), 'idle-ttl', 'releasingReason exposes active idle-ttl disable');

    releaseDisable();
    await wait(15);
    assert.equal(h.controller.releasingReason(rec), null);
    assert.equal(h.controller.isDormant(rec), true);
    assert.equal(h.controller.isIdleDormant(rec), true);

    // Re-provision, defer idle-ttl behind an in-flight call, then simulate turn activity before call settles.
    releaseDisable = null;
    await h.controller.ensureProvisioned(rec);
    inFlight.set(rec.key, 1);
    await wait(65);
    assert.equal(disableCalls, 1, 'in-flight call must defer idle-ttl disable');

    h.controller.noteTurnActivity(rec);
    inFlight.set(rec.key, 0);
    const settled = await h.controller.notifyCallSettled(rec);
    assert.equal(settled.released, false);
    assert.equal(disableCalls, 1, 'noteTurnActivity must cancel pending idle-ttl so call settlement does not disable');

    // Queued-but-not-started window: notifyCallSettled deletes pendingReleases and enqueues idle-ttl before disable starts;
    // noteTurnActivity arriving right then (disableCalls unchanged, releasingReason===null) must still bump epoch and abort disable.
    inFlight.set(rec.key, 1);
    await wait(65);
    assert.equal(disableCalls, 1);
    inFlight.set(rec.key, 0);
    const settledQueuedPromise = h.controller.notifyCallSettled(rec);
    assert.equal(disableCalls, 1, 'queued idle-ttl must not have entered disable synchronously yet');
    assert.equal(h.controller.releasingReason(rec), null);
    h.controller.noteTurnActivity(rec);
    const settledQueued = await settledQueuedPromise;
    assert.equal(settledQueued.released, false);
    assert.equal(disableCalls, 1, 'noteTurnActivity during queued-but-not-started window must abort idle-ttl disable');
    assert.equal(h.controller.isDormant(rec), false);
    assert.equal(h.controller.isIdleDormant(rec), false);
  } finally {
    h.dispose();
  }
});

test('timeout: slow releaseQueues disable does not exhaust ensureProvisioned budget, while hung release is bounded', async () => {
  const rec = alwaysRecord({ key: 'json-slow-rel', serverName: 'slowrel' });
  let disableCalls = 0;
  let provisionCalls = 0;
  let hangDisable = false;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 30,
    pollIntervalMs: 5,
    disableImpl: async (_record, toolNames) => {
      disableCalls += 1;
      if (hangDisable) return new Promise(() => {});
      await wait(70);
      toolNames.delete('mcp__slowrel__ping');
    },
    provisionImpl: async (_record, toolNames) => {
      provisionCalls += 1;
      if (provisionCalls >= 2) {
        await wait(15);
      }
      toolNames.add('mcp__slowrel__ping');
    },
  });
  try {
    await h.controller.ensureProvisioned(rec);
    assert.equal(provisionCalls, 1);

    // Wait for idle-ttl to enter 70ms disable (longer than ensureProvisioned timeoutMs: 45).
    await wait(45);
    assert.equal(disableCalls, 1);
    assert.equal(h.controller.releasingReason(rec), 'idle-ttl');

    const wakeRes = await h.controller.ensureProvisioned(rec, { timeoutMs: 45 });
    assert.equal(wakeRes.provisioned, true);
    assert.equal(wakeRes.toolCount, 1);
    assert.equal(provisionCalls, 2);
    assert.equal(h.controller.isDormant(rec), false);
    assert.equal(h.controller.isIdleDormant(rec), false);

    // Wait past any potential late-disable window to confirm no spurious re-disable fired.
    await wait(25);
    assert.equal(disableCalls, 1);

    // Now simulate a truly hung release; bounded by releaseTimeoutMs without calling provision.
    hangDisable = true;
    await wait(45);
    assert.equal(disableCalls, 2);
    await assert.rejects(
      () => h.controller.ensureProvisioned(rec, { timeoutMs: 45, releaseTimeoutMs: 30 }),
      /Timed out after 30ms waiting for release/,
    );
    assert.equal(provisionCalls, 2, 'hung release timeout must not start provision concurrently');
    assert.equal(h.controller.isProvisioning(rec), false, 'hung release timeout must clear inflight');
  } finally {
    h.dispose();
  }
});

test('timeout: ensureProvisioned still honors releaseTimeoutMs when beginExternalProvision holds barrier behind hung disable', async () => {
  const rec = alwaysRecord({ key: 'json-ext-hung', serverName: 'exthung' });
  let releaseHungDisable;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 30,
    pollIntervalMs: 5,
    disableImpl: () => new Promise((resolve) => {
      releaseHungDisable = resolve;
    }),
  });
  try {
    await h.controller.ensureProvisioned(rec);
    await wait(45);
    assert.equal(h.controller.releasingReason(rec), 'idle-ttl');

    // First verify bounded beginExternalProvision rolls back its barrier on timeout.
    const extStart = Date.now();
    await assert.rejects(
      () => h.controller.beginExternalProvision(rec, { timeoutMs: 35 }),
      /Timed out after 35ms waiting for external provision barrier/,
    );
    assert.ok(Date.now() - extStart < 250, 'bounded beginExternalProvision must reject near 35ms');
    assert.equal(h.controller.isProvisioning(rec), false, 'timed-out beginExternalProvision must release external barrier');

    // Now start an unbounded external provision holding the barrier behind the hung disable;
    // ensureProvisioned({ releaseTimeoutMs: 30 }) must STILL time out near 30ms instead of hanging.
    let extErr = null;
    const unboundedExt = h.controller.beginExternalProvision(rec).catch((err) => { extErr = err; });
    await wait(10);
    assert.equal(h.controller.isProvisioning(rec), true);

    const wakeStart = Date.now();
    await assert.rejects(
      () => h.controller.ensureProvisioned(rec, { timeoutMs: 45, releaseTimeoutMs: 30 }),
      /Timed out after 30ms waiting for release/,
    );
    assert.ok(Date.now() - wakeStart < 250, 'ensureProvisioned must honor releaseTimeoutMs even behind external barrier');

    releaseHungDisable();
    await unboundedExt;
    assert.equal(extErr, null);
    h.controller.endExternalProvision(rec, { flushRelease: false });
  } finally {
    h.dispose();
  }
});

test('scope-governed session -> always registers deferredKeys so exit reclaims even without TTL', async () => {
  const rec = sessionRecord({ key: 'json-gov-mode', serverName: 'govmode' });
  const records = [rec];
  const h = createHarness({
    records,
    idleTtlMs: 0,
    isGovernedByScope: () => true,
  });
  try {
    assert.equal(h.controller.isDeferred(rec), false);
    const alwaysRec = { ...rec, injectionMode: 'always' };
    records[0] = alwaysRec;
    await h.controller.onModeChanged(alwaysRec);
    assert.equal(h.controller.isDeferred(alwaysRec), true, 'governed session->always must register deferredKeys');
    const rel = await h.controller.releaseIfIdle(alwaysRec, { immediate: true, reason: 'directory' });
    assert.equal(rel.released, true, 'governed always from session->always must reclaim on exit');
    assert.equal(h.controller.isDormant(alwaysRec), true);
  } finally {
    h.dispose();
  }
});

test('concurrency: followSuperseded wake retries after external provision skips dormant connection', async () => {
  const rec = alwaysRecord({ key: 'json-follow-sup', serverName: 'followsup' });
  let releaseDisable;
  let provCalls = 0;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 30,
    pollIntervalMs: 5,
    disableImpl: (_r, toolNames) => new Promise((resolve) => {
      releaseDisable = () => {
        toolNames.delete('mcp__followsup__ping');
        resolve();
      };
    }),
    provisionImpl: (_r, toolNames) => {
      provCalls += 1;
      toolNames.add('mcp__followsup__ping');
      return Promise.resolve();
    },
  });
  try {
    await h.controller.ensureProvisioned(rec);
    provCalls = 0;
    await wait(45);
    assert.equal(typeof releaseDisable, 'function');

    // Wake arrives first during in-flight disable, then external (e.g. OAuth) enters barrier.
    const wakeP = h.controller.ensureProvisioned(rec, { followSuperseded: true, timeoutMs: 200 });
    await wait(10);
    const extP = h.controller.beginExternalProvision(rec);
    await wait(10);

    // Disable finishes -> wake yields superseded -> OAuth sees dormant & skips -> wake retries and provisions!
    releaseDisable();
    await extP;
    assert.equal(h.controller.isDormant(rec), true);
    h.controller.endExternalProvision(rec, { flushRelease: false });

    const wakeRes = await wakeP;
    assert.equal(wakeRes.provisioned, true);
    assert.equal(wakeRes.toolCount, 1);
    assert.equal(provCalls, 1);
    assert.equal(h.controller.isDormant(rec), false);
  } finally {
    h.dispose();
  }
});

test('scope-governed session -> always: losing last session mid-provision flushes release on finish', async () => {
  const rec = sessionRecord({ key: 'json-gov-mid', serverName: 'govmid' });
  const records = [rec];
  let eligible = true;
  let finishModeProv;
  let disableCalls = 0;
  const h = createHarness({
    records,
    idleTtlMs: 0,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => eligible,
    provisionImpl: (_r, toolNames) => new Promise((resolve) => {
      finishModeProv = () => {
        toolNames.add('mcp__govmid__ping');
        resolve();
      };
    }),
    disableImpl: (_r, toolNames) => {
      disableCalls += 1;
      toolNames.delete('mcp__govmid__ping');
      return Promise.resolve();
    },
  });
  try {
    const alwaysRec = { ...rec, injectionMode: 'always' };
    records[0] = alwaysRec;
    const modeP = h.controller.onModeChanged(alwaysRec);
    await wait(10);
    assert.equal(typeof finishModeProv, 'function');
    assert.equal(h.controller.isDeferred(alwaysRec), true, 'deferredKeys must be registered before provision completes');

    // Last session leaves while onModeChanged is awaiting provision.
    eligible = false;
    const midRel = await h.controller.releaseIfIdle(alwaysRec, {
      immediate: true,
      reason: 'directory',
      deferIfProvisioning: true,
    });
    assert.deepEqual(midRel, { released: false, reason: 'inflight' });

    finishModeProv();
    await modeP;
    await wait(20);
    assert.equal(disableCalls, 1, 'deferred exit release must run automatically once mode-change provision finishes');
    assert.equal(h.controller.isDormant(alwaysRec), true);
    assert.equal(h.toolNames.has('mcp__govmid__ping'), false);
  } finally {
    h.dispose();
  }
});

test('concurrency: followSuperseded wake skips re-provision when workspace eligibility is lost during OAuth barrier', async () => {
  const rec = alwaysRecord({ key: 'json-sup-inelig', serverName: 'supinelig' });
  let releaseDisable;
  let provCalls = 0;
  let eligible = true;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 30,
    pollIntervalMs: 5,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => eligible,
    disableImpl: (_r, toolNames) => new Promise((resolve) => {
      releaseDisable = () => {
        toolNames.delete('mcp__supinelig__ping');
        resolve();
      };
    }),
    provisionImpl: (_r, toolNames) => {
      provCalls += 1;
      toolNames.add('mcp__supinelig__ping');
      return Promise.resolve();
    },
  });
  try {
    assert.equal(h.controller.shouldProvisionAtStartup(rec), true);
    await h.controller.ensureProvisioned(rec);
    provCalls = 0;
    await wait(45);
    assert.equal(typeof releaseDisable, 'function');

    const wakeP = h.controller.ensureProvisioned(rec, {
      followSuperseded: true,
      verifyEligibility: true,
      timeoutMs: 200,
    });
    await wait(10);
    const extP = h.controller.beginExternalProvision(rec);
    await wait(10);

    // Last session leaves during the barrier while OAuth + wake are waiting on disable.
    eligible = false;
    const exitRel = await h.controller.releaseIfIdle(rec, {
      immediate: true,
      reason: 'directory',
      deferIfProvisioning: true,
    });
    assert.deepEqual(exitRel, { released: false, reason: 'inflight' });

    releaseDisable();
    await extP;
    assert.equal(h.controller.isDormant(rec), true);
    h.controller.endExternalProvision(rec, { flushRelease: false });

    const wakeRes = await wakeP;
    assert.equal(wakeRes.skipped, true);
    assert.equal(wakeRes.reason, 'ineligible');
    assert.equal(provCalls, 0, 'superseded retry must NOT re-provision an ineligible connection');
    assert.equal(h.controller.isDormant(rec), true);
    assert.equal(h.toolNames.has('mcp__supinelig__ping'), false);
  } finally {
    h.dispose();
  }
});

test('runtime-imported project-scoped always connection registers deferredKeys on markActive and reclaims without TTL', async () => {
  const rec = alwaysRecord({ key: 'json-rt-import', serverName: 'rtimport' });
  let eligible = true;
  const h = createHarness({
    records: [rec],
    idleTtlMs: 0,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => eligible,
  });
  try {
    await h.controller.beginExternalProvision(rec);
    h.toolNames.add('mcp__rtimport__ping');
    h.controller.markActive(rec, { preservePendingProvision: true });
    h.controller.endExternalProvision(rec, { flushRelease: true });

    assert.equal(h.controller.isDeferred(rec), true, 'markActive on governed record must register deferredKeys');

    eligible = false;
    const rel = await h.controller.releaseIfIdle(rec, { immediate: true, reason: 'directory' });
    assert.equal(rel.released, true, 'runtime-imported governed always must reclaim even with idleTtlMs=0');
    assert.equal(h.controller.isDormant(rec), true);
    assert.equal(h.toolNames.has('mcp__rtimport__ping'), false);
  } finally {
    h.dispose();
  }
});

test('syncScopeGovernance clears stale deferredKeys in shouldProvisionAtStartup and onModeChanged(session)', async () => {
  const records = [alwaysRecord({ key: 'json-sync-clear', serverName: 'syncclear' })];
  let governed = true;
  const h = createHarness({
    records,
    idleTtlMs: 0,
    isGovernedByScope: () => governed,
    isEligibleAtStartup: () => true,
  });
  try {
    assert.equal(h.controller.shouldProvisionAtStartup(records[0]), true);
    assert.equal(h.controller.isDeferred(records[0]), true);

    governed = false;
    assert.equal(h.controller.shouldProvisionAtStartup(records[0]), true);
    assert.equal(h.controller.isDeferred(records[0]), false, 'shouldProvisionAtStartup must clear deferredKeys when no longer governed');

    governed = true;
    assert.equal(h.controller.shouldProvisionAtStartup(records[0]), true);
    assert.equal(h.controller.isDeferred(records[0]), true);

    records[0] = { ...records[0], injectionMode: 'session' };
    await h.controller.onModeChanged(records[0]);
    assert.equal(h.controller.isDeferred(records[0]), false, 'onModeChanged(session) must clear stale deferredKeys');
  } finally {
    h.dispose();
  }
});
