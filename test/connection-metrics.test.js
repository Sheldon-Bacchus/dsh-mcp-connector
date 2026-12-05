import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import * as nodeFs from 'node:fs';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  DEFAULT_RING_SIZE,
  createConnectionMetrics,
  metrics,
} from '../lib/connection-metrics.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { provision as provisionEntry, disable as disableEntry } from '../lib/mcp-provision.js';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery' || specifier === '@deepseek-ai/dsh-storage-domain') {
      return { shortCircuit: true, url: `stub://${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub://@deepseek-ai/schemastery') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          function makeNode(extra = {}) {
            const node = {
              ...extra,
              default() { return node; },
              volatile() { return node; },
              description() { return node; },
              hidden() { return node; },
            };
            return node;
          }
          const z = {
            object: (s) => makeNode({ shape: s }),
            string: () => makeNode(),
            number: () => makeNode(),
            boolean: () => makeNode(),
            array: () => makeNode(),
            any: () => makeNode(),
            union: () => makeNode(),
            const: (v) => makeNode({ value: v }),
          };
          export default z;
        `,
      };
    }
    if (url === 'stub://@deepseek-ai/dsh-storage-domain') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          export function defineDomain(def) { return def; }
          export function domainTable(schema) { return { schema }; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { apply } = await import('../lib/index.js');

function createLazyHarness({
  initialTools = [],
  provisionImpl,
  disableImpl,
  idleGraceMs = 30,
  pollIntervalMs = 5,
  requestTimeoutMs = 500,
  sessionToolGrants,
  metrics: metricsCollector,
} = {}) {
  const toolNames = new Set(initialTools);
  const agents = [];
  const agentsSvc = { list: () => agents, get: (id) => agents.find((a) => a.id === id) };
  const toolsSvc = {
    definitions: () => [...toolNames].map((name) => ({ name })),
    guard: () => () => {},
    restrict: () => () => {},
  };
  const ctx = {
    tools: toolsSvc,
    on: () => () => {},
    inject(deps, cb) {
      const scope = { effect: (fn) => fn(), on: () => () => {} };
      if (deps.includes('agents')) scope.agents = agentsSvc;
      if (deps.includes('tools')) scope.tools = toolsSvc;
      cb(scope);
      return () => {};
    },
  };

  const controller = createLazySpawnController(ctx, {
    provision: async (record, opts) => {
      if (provisionImpl) return provisionImpl(record, opts, toolNames);
    },
    disable: async (record) => {
      if (disableImpl) return disableImpl(record, toolNames);
    },
    sessionToolGrants,
    metrics: metricsCollector,
    requestTimeoutMs,
    idleGraceMs,
    pollIntervalMs,
    logger: { warn() {}, info() {} },
  });

  return { controller, toolNames };
}

function createInMemoryStorageDomain(initialConnections = [], initialGrants = [], { onConnectionsPut } = {}) {
  const tables = new Map();
  const tableFor = (name) => {
    if (!tables.has(name)) {
      const store = new Map();
      tables.set(name, {
        get: async (k) => store.get(k),
        put: async (k, v) => {
          if (name === 'connections' && onConnectionsPut) onConnectionsPut(k, v);
          store.set(k, structuredClone(v));
        },
        delete: async (k) => store.delete(k),
        entries: () => [...store.entries()].map(([k, v]) => [k, structuredClone(v)]),
      });
    }
    return tables.get(name);
  };
  const connTable = tableFor('connections');
  for (const rec of initialConnections) connTable.put(rec.key, rec);
  const grantTable = tableFor('grants');
  for (const g of initialGrants) grantTable.put(g.key, g);
  return {
    open: async () => ({
      tables: { get: (name) => tableFor(name) },
      close: async () => {},
    }),
  };
}

function createApplyHarness({
  initialConnections = [],
  initialGrants = [],
  initialTools = [],
  onProvision,
  onDisable,
  onConnectionsPut,
  configOverrides = {},
  profileDir,
} = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'mcp-apply-metrics-'));
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredRoutes = new Map();
  const loaderEntries = new Map();
  const cleanups = [];
  const toolSchemas = new Map();
  for (const name of initialTools) {
    toolSchemas.set(name, { name, title: name, description: '' });
  }
  const eventListeners = new Map();
  const retainedListeners = new Map();

  const agent = {
    id: 'sess_main',
    session: { id: 'sess_main', header: {} },
    ctx: { tools: { restrict: () => () => {} } },
  };
  const agentsSvc = { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) };
  const toolsSvc = {
    register(def) {
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
    definitions: () => [...toolSchemas.values()].map((s) => ({ name: s.name })),
    schemas: () => [...toolSchemas.values()],
    guard: () => () => {},
    restrict: () => () => {},
  };
  const loaderSvc = {
    entries: () => [...loaderEntries.values()],
    resolve: (id) => {
      const entry = loaderEntries.get(id);
      if (!entry) throw new Error(`missing entry ${id}`);
      return entry;
    },
    create: async ({ id, name, config, disabled }) => {
      const entry = { id, name, disabled: Boolean(disabled), options: { id, name, config, disabled: Boolean(disabled) } };
      loaderEntries.set(id, entry);
      if (!disabled) await onProvision?.(id, config, toolSchemas, ctx);
    },
    update: async (id, patch) => {
      const prev = loaderEntries.get(id);
      if (!prev) throw new Error(`missing entry ${id}`);
      const nextDisabled = patch.disabled ?? prev.disabled;
      const nextConfig = patch.config ?? prev.options.config;
      const next = {
        ...prev,
        disabled: nextDisabled,
        options: { ...prev.options, config: nextConfig, disabled: nextDisabled },
      };
      loaderEntries.set(id, next);
      if (nextDisabled) await onDisable?.(id, nextConfig, toolSchemas, ctx);
      else await onProvision?.(id, nextConfig, toolSchemas, ctx);
    },
    remove: async (id) => {
      loaderEntries.delete(id);
    },
  };
  const commandsSvc = {
    register(def) {
      registeredCommands.set(def.name, def);
      return () => registeredCommands.delete(def.name);
    },
  };
  const webServerSvc = {
    register(route) {
      registeredRoutes.set(route.path, route);
      return () => registeredRoutes.delete(route.path);
    },
  };
  const services = {
    agents: agentsSvc,
    tools: toolsSvc,
    loader: loaderSvc,
    commands: commandsSvc,
    webServer: webServerSvc,
    webStartup: { trustedHosts: ['127.0.0.1:3000'] },
    connection: { admit: () => ({ peer: { id: 'p1', principal: { kind: 'owner' } } }) },
    workspaceRegistry: { list: () => [], get: () => undefined },
    storageDomain: createInMemoryStorageDomain(initialConnections, initialGrants, { onConnectionsPut }),
    ...(profileDir ? { profileContext: { dir: profileDir } } : {}),
  };

  function addListener(type, fn) {
    if (!eventListeners.has(type)) eventListeners.set(type, new Set());
    eventListeners.get(type).add(fn);
    if (!retainedListeners.has(type)) retainedListeners.set(type, []);
    retainedListeners.get(type).push(fn);
    return () => {
      eventListeners.get(type)?.delete(fn);
    };
  }

  const ctx = {
    ...services,
    get: (dep) => services[dep],
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    on: addListener,
    inject(deps, cb) {
      const scope = {
        effect: (fn) => ctx.effect(fn),
        on: addListener,
        inject: (...args) => ctx.inject(...args),
        get: (dep) => services[dep],
      };
      for (const dep of deps) {
        if (!services[dep]) return () => {};
        scope[dep] = services[dep];
      }
      cb(scope);
      return () => {};
    },
  };

  let capturedMetrics = null;
  const config = {
    catalogUrl: '',
    catalogTtlMs: 60_000,
    connectors: [],
    persistSecrets: true,
    __sessionToolGrantsPath: join(tempDir, 'session-tool-grants.json'),
    __metricsPath: join(tempDir, 'mcp_connector_metrics.json'),
    entryPrefix: 'mcp',
    callbackTimeoutMs: 10_000,
    requestTimeoutMs: 3_000,
    startupTimeoutMs: 3_000,
    refreshSkewMs: 60_000,
    refreshRetryBaseMs: 1_000,
    refreshRetryMaxMs: 5_000,
    openBrowser: false,
    account: 'default',
    showSidebarEntry: true,
    compactManagementTools: false,
    locale: 'zh-CN',
    frameAncestors: ['self'],
    __onMetrics: (m) => { capturedMetrics = m; },
    ...configOverrides,
  };

  async function dispatchExecute(exec, next) {
    const handlers = [...(eventListeners.get('tools/execute') ?? [])];
    let idx = 0;
    async function step() {
      if (idx >= handlers.length) return typeof next === 'function' ? next() : undefined;
      const fn = handlers[idx++];
      return fn(exec, step);
    }
    return step();
  }

  function emitResult(exec, outcome) {
    for (const fn of [...(eventListeners.get('tools/result') ?? [])]) {
      fn(exec, outcome);
    }
  }

  function emitToolsChange(event = {}) {
    for (const fn of [...(eventListeners.get('tools/change') ?? [])]) {
      fn(event);
    }
  }

  return {
    ctx,
    config,
    tempDir,
    toolSchemas,
    metricsPath: config.__metricsPath,
    getMetrics: () => capturedMetrics,
    dispatchExecute,
    emitResult,
    emitToolsChange,
    retainedListeners,
    async start() {
      await apply(ctx, config);
    },
    dispose() {
      for (const fn of cleanups.splice(0).reverse()) fn();
    },
    cleanupFiles() {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('connection-metrics: 成功供给与超时失败分别记录 provisionCount / provisionFailures 与冷启动耗时', () => {
  const m = createConnectionMetrics();

  // 1. 成功供给（含两阶段 loader + ready）
  m.recordProvisionLoader('conn-ok', { ok: true, durationMs: 35, reason: 'on-demand' });
  m.recordProvision('conn-ok', { ok: true, durationMs: 120, reason: 'on-demand' });
  // 2. 超时失败（不得污染成功冷启动分位）
  m.recordProvision('conn-fail', { ok: false, durationMs: 15_000, reason: 'on-demand' });
  m.recordProvision('conn-ok', { ok: false, durationMs: 15_000, reason: 'reconcile' });

  const snap = m.snapshot();
  assert.equal(snap['conn-ok'].provisionCount, 2);
  assert.equal(snap['conn-ok'].provisionFailures, 1);
  assert.equal(snap['conn-ok'].loaderP50Ms, 35);
  assert.equal(snap['conn-ok'].coldStartP50Ms, 120);
  assert.equal(snap['conn-ok'].coldStartP95Ms, 120);

  assert.equal(snap['conn-fail'].provisionCount, 1);
  assert.equal(snap['conn-fail'].provisionFailures, 1);
  assert.equal(snap['conn-fail'].coldStartP50Ms, null);
  assert.equal(snap['conn-fail'].coldStartP95Ms, null);
});

test('connection-metrics: 环形缓冲在超过 N=200 条时截断并保留最近采样（定长循环数组）', () => {
  let nowMs = 1_000;
  const m = createConnectionMetrics({ now: () => nowMs });
  assert.equal(DEFAULT_RING_SIZE, 200);

  // 触发 251 次调用 -> 产生 250 个间隔（1..250 ms），应只保留最近的 51..250 ms
  for (let i = 0; i <= 250; i += 1) {
    const startMono = m.recordCallStart('conn-ring');
    m.recordCallEnd('conn-ring', { ok: true, startedAtMono: startMono });
    nowMs += i + 1;
  }

  // 触发 250 次成功供给（1..250 ms），冷启动分位应基于最近 200 条（51..250 ms）
  for (let i = 1; i <= 250; i += 1) {
    m.recordProvision('conn-ring', { ok: true, durationMs: i, reason: 'on-demand' });
  }

  const entry = m.snapshot()['conn-ring'];
  assert.equal(entry.callCount, 251);
  assert.equal(entry.intervalsMs.length, 200);
  assert.equal(entry.intervalsMs[0], 51);
  assert.equal(entry.intervalsMs[199], 250);
  assert.equal(entry.provisionCount, 250);
  assert.equal(entry.provisionFailures, 0);
  // 51..250 共 200 个数：P50 第 100 位 = 150；P95 第 190 位 = 240
  assert.equal(entry.coldStartP50Ms, 150);
  assert.equal(entry.coldStartP95Ms, 240);
});

test('connection-metrics: inFlight 在 start/end 配对及并发后归零，且永不为负，超时泄漏显式标 stale', () => {
  let nowMs = 10_000;
  const m = createConnectionMetrics({ now: () => nowMs, staleThresholdMs: 600_000 });

  const s1 = m.recordCallStart('conn-flight');
  nowMs += 20;
  const s2 = m.recordCallStart('conn-flight');
  assert.equal(m.snapshot()['conn-flight'].inFlight, 2);
  assert.equal(m.snapshot()['conn-flight'].stale, false);

  nowMs += 30;
  m.recordCallEnd('conn-flight', { ok: true, startedAtMono: s2 });
  assert.equal(m.snapshot()['conn-flight'].inFlight, 1);
  assert.equal(m.snapshot()['conn-flight'].callCount, 1);

  nowMs += 10;
  m.recordCallEnd('conn-flight', { ok: false, startedAtMono: s1 });
  assert.equal(m.snapshot()['conn-flight'].inFlight, 0);
  assert.equal(m.snapshot()['conn-flight'].callCount, 2);
  assert.equal(m.snapshot()['conn-flight'].lastUsedAt, 10_060);

  // 单独触发 recordCallEnd 不让 inFlight 变成负数
  nowMs += 500;
  m.recordCallEnd('conn-flight', { ok: true, durationMs: 12 });
  assert.equal(m.snapshot()['conn-flight'].inFlight, 0);
  assert.equal(m.snapshot()['conn-flight'].callCount, 3);
  assert.deepEqual(m.snapshot()['conn-flight'].intervalsMs, [20, 540]);

  // 模拟在途泄漏超过 staleThresholdMs，snapshot 显式标 stale 且附带 pendingToolCalls
  m.recordCallStart('conn-flight');
  nowMs += 600_000;
  const staleSnap = m.snapshot()['conn-flight'];
  assert.equal(staleSnap.inFlight, 1);
  assert.equal(staleSnap.stale, true);
  assert.equal(staleSnap.pendingToolCalls.size, 1);
  assert.ok(staleSnap.pendingToolCalls.oldestAgeMs >= 600_000);
});

test('connection-metrics: P50/P95 20个样本的P95是第19个（nearest-rank）及非法输入容错', () => {
  const m = createConnectionMetrics({ now: () => 1_700_000_000_000 });
  // 20 个乱序样本 10..200：ceil(0.50*20)=10 -> 100；ceil(0.95*20)=19 -> 190
  const samples = [200, 10, 190, 20, 180, 30, 170, 40, 160, 50, 150, 60, 140, 70, 130, 80, 120, 90, 110, 100];
  for (const ms of samples) {
    m.recordProvision('conn-p20', { ok: true, durationMs: ms, reason: 'startup-gate' });
  }
  const snap = m.snapshot()['conn-p20'];
  assert.equal(snap.coldStartP50Ms, 100);
  assert.equal(snap.coldStartP95Ms, 190);

  // 容错：非法 key 不抛错、不污染 snapshot
  assert.doesNotThrow(() => {
    m.recordCallStart('');
    m.recordCallStart(null);
    m.recordCallEnd(undefined, { ok: true, durationMs: 1 });
    m.recordCallResult(null, { ok: true, durationMs: 1 });
    m.recordProvision('', { ok: true, durationMs: 10 });
    m.recordRelease(null, 'idle');
  });
  assert.deepEqual(Object.keys(m.snapshot()), ['conn-p20']);

  m.reset();
  assert.deepEqual(m.snapshot(), {});
});

test('connection-metrics: flush 原子性——写入中断后旧文件仍是完整有效 JSON 且无临时文件残留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-metrics-atomic-'));
  try {
    const file = join(dir, 'mcp_connector_metrics.json');
    const initialJson = JSON.stringify({
      flushedAt: '2026-01-01T00:00:00.000Z',
      connections: { old: { callCount: 7, inFlight: 0 } },
    }, null, 2);
    writeFileSync(file, initialJson, 'utf8');

    const m = createConnectionMetrics({
      fsOps: {
        writeSync(fd, buf, offset, length) {
          // 先写出一半破坏性字节到临时文件，随后模拟磁盘中断抛错
          nodeFs.writeSync(fd, buf, offset, Math.min(8, length));
          throw new Error('EIO: simulated mid-write failure');
        },
      },
    });
    m.recordCallStart('conn-new');
    m.recordCallEnd('conn-new', { ok: true, durationMs: 5 });

    assert.equal(m.flush(file), false);
    // 旧文件必须保持完整且可解析，仍是原始数据
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.connections.old.callCount, 7);
    assert.equal(parsed.connections['conn-new'], undefined);
    // 临时文件必须已被清理，目录中只剩目标文件
    assert.deepEqual(readdirSync(dir), ['mcp_connector_metrics.json']);

    // 正常原子落盘成功
    const mOk = createConnectionMetrics();
    mOk.recordCallStart('conn-ok');
    mOk.recordCallEnd('conn-ok', { ok: true, durationMs: 10 });
    assert.equal(mOk.flush(file), true);
    const updated = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(updated.connections['conn-ok'].callCount, 1);
    assert.deepEqual(readdirSync(dir), ['mcp_connector_metrics.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lazy-spawn 埋点：注入独立 collector（不污染全局单例），覆盖 ensureProvisioned、session→always 与 releaseIfIdle', async () => {
  metrics.reset();
  const isolated = createConnectionMetrics();
  try {
    const recOk = { key: 'k-ok', serverName: 'srv_ok', injectionMode: 'session', enabled: true };
    const recTimeout = { key: 'k-to', serverName: 'srv_to', injectionMode: 'session', enabled: true };
    const recAlways = { key: 'k-always', serverName: 'srv_always', injectionMode: 'always', enabled: true };
    const recRef = { key: 'k-ref', serverName: 'srv_ref', injectionMode: 'session', enabled: true };
    const recInflight = { key: 'k-inf', serverName: 'srv_inf', injectionMode: 'session', enabled: true };
    const recMode = { key: 'k-mode', serverName: 'srv_mode', injectionMode: 'session', enabled: true };

    let releaseInflightProvision;
    const h = createLazyHarness({
      metrics: isolated,
      idleGraceMs: 25,
      pollIntervalMs: 5,
      sessionToolGrants: {
        hasPersistedGrantsForConnection: (k) => k === recRef.key,
        hasActiveGrantForConnection: () => false,
      },
      provisionImpl: async (record, _opts, toolNames) => {
        if (record.key === recOk.key) {
          setTimeout(() => toolNames.add('mcp__srv_ok__ping'), 15);
        } else if (record.key === recInflight.key) {
          await new Promise((resolve) => { releaseInflightProvision = resolve; });
          toolNames.add('mcp__srv_inf__ping');
        } else if (record.key === recMode.key) {
          toolNames.add('mcp__srv_mode__ping');
        }
      },
    });

    // 1. ensureProvisioned 成功（两阶段样本）
    const okRes = await h.controller.ensureProvisioned(recOk, { timeoutMs: 300 });
    assert.equal(okRes.provisioned, true);

    // 2. ensureProvisioned 超时失败
    await assert.rejects(
      () => h.controller.ensureProvisioned(recTimeout, { timeoutMs: 30 }),
      /Timed out/,
    );

    // 3. onModeChanged (session -> always) 直接 provision 路径采样
    const modeRes = await h.controller.onModeChanged({ ...recMode, injectionMode: 'always' });
    assert.equal(modeRes.provisioned, true);

    // 4. releaseIfIdle 各个分支
    const rAlways = await h.controller.releaseIfIdle(recAlways);
    assert.deepEqual(rAlways, { released: false, reason: 'always' });

    const rRef = await h.controller.releaseIfIdle(recRef);
    assert.deepEqual(rRef, { released: false, refCount: 1 });

    // inflight 途中立即 release -> 记录 inflight-skip
    const infPromise = h.controller.ensureProvisioned(recInflight, { timeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 10));
    const rInf = await h.controller.releaseIfIdle(recInflight, { immediate: true });
    assert.deepEqual(rInf, { released: false, reason: 'inflight' });
    releaseInflightProvision();
    await infPromise;

    // 宽限期定时器释放：先记 scheduled，到期后记 idle
    const rSched = await h.controller.releaseIfIdle(recOk);
    assert.equal(rSched.scheduled, true);
    assert.equal(isolated.snapshot()[recOk.key].lastReleaseReason, 'scheduled');
    await new Promise((r) => setTimeout(r, 50));

    const snap = isolated.snapshot();
    assert.equal(snap[recOk.key].provisionCount, 1);
    assert.equal(snap[recOk.key].provisionFailures, 0);
    assert.ok(snap[recOk.key].loaderP50Ms >= 0);
    assert.ok(snap[recOk.key].coldStartP50Ms >= 0);
    assert.equal(snap[recOk.key].lastReleaseReason, 'idle');

    assert.equal(snap[recTimeout.key].provisionCount, 1);
    assert.equal(snap[recTimeout.key].provisionFailures, 1);
    assert.equal(snap[recTimeout.key].coldStartP50Ms, null);

    assert.equal(snap[recMode.key].provisionCount, 1);
    assert.equal(snap[recMode.key].provisionFailures, 0);
    assert.ok(snap[recMode.key].loaderP50Ms >= 0);
    assert.ok(snap[recMode.key].coldStartP50Ms >= 0);

    assert.equal(snap[recAlways.key].lastReleaseReason, 'always');
    assert.equal(snap[recRef.key].lastReleaseReason, 'refcount');
    assert.equal(snap[recInflight.key].lastReleaseReason, 'inflight-skip');

    // 全局单例未被污染
    assert.deepEqual(metrics.snapshot(), {});

    h.controller.dispose();
  } finally {
    metrics.reset();
  }
});

test('行为等价证明：接埋点 vs 未接埋点的 lazy-spawn 对同一事件序列产生完全一致的 loader create/update/disable 调用次数与顺序', async () => {
  async function runSequence({ withMetrics }) {
    const trace = [];
    const loaderEntries = new Map();
    const toolNames = new Set();
    let agentsAvailable = true;
    let activeAgents = [{ id: 'agent_a', cwd: '/proj-a' }];
    let activeWorkspace = '/proj-a';

    const agentsSvc = {
      list: () => (agentsAvailable ? activeAgents : undefined),
      get: (id) => (agentsAvailable ? activeAgents.find((a) => a.id === id) : undefined),
    };
    const toolsSvc = {
      definitions: () => [...toolNames].map((name) => ({ name })),
      guard: () => () => {},
      restrict: () => () => {},
    };
    const loaderSvc = {
      resolve: (id) => {
        const entry = loaderEntries.get(id);
        if (!entry) throw new Error(`missing ${id}`);
        return entry;
      },
      create: async ({ id, name, config, disabled }) => {
        trace.push(`create:${id}:${disabled ? 'disabled' : 'enabled'}`);
        loaderEntries.set(id, { id, name, disabled: Boolean(disabled), options: { id, name, config, disabled: Boolean(disabled) } });
        if (!disabled && config?.serverName) {
          toolNames.add(`mcp__${config.serverName}__ping`);
        }
      },
      update: async (id, patch) => {
        const prev = loaderEntries.get(id);
        if (!prev) throw new Error(`missing ${id}`);
        const nextDisabled = patch.disabled ?? prev.disabled;
        const nextConfig = patch.config ?? prev.options.config;
        trace.push(`${nextDisabled ? 'disable' : 'update'}:${id}`);
        loaderEntries.set(id, {
          ...prev,
          disabled: nextDisabled,
          options: { ...prev.options, config: nextConfig, disabled: nextDisabled },
        });
        const srv = nextConfig?.serverName;
        if (srv) {
          if (nextDisabled) toolNames.delete(`mcp__${srv}__ping`);
          else toolNames.add(`mcp__${srv}__ping`);
        }
      },
      remove: async (id) => {
        trace.push(`remove:${id}`);
        loaderEntries.delete(id);
      },
    };

    const ctx = {
      tools: toolsSvc,
      loader: loaderSvc,
      on: () => () => {},
      inject(deps, cb) {
        const scope = { effect: (fn) => fn(), on: () => () => {} };
        if (deps.includes('agents')) scope.agents = agentsSvc;
        if (deps.includes('tools')) scope.tools = toolsSvc;
        cb(scope);
        return () => {};
      },
    };
    const pluginConfig = { entryPrefix: 'mcp' };
    const grants = new Map();

    const recProjA = {
      key: 'conn-proj-a',
      serverName: 'srv_a',
      transport: 'streamable-http',
      url: 'https://example.com/a',
      injectionMode: 'always',
      enabled: true,
      project: '/proj-a',
    };
    const recProjB = {
      key: 'conn-proj-b',
      serverName: 'srv_b',
      transport: 'streamable-http',
      url: 'https://example.com/b',
      injectionMode: 'always',
      enabled: true,
      project: '/proj-b',
    };
    const recSess = {
      key: 'conn-sess',
      serverName: 'srv_sess',
      transport: 'streamable-http',
      url: 'https://example.com/s',
      injectionMode: 'session',
      enabled: true,
    };
    const records = [recProjA, recProjB, recSess];

    let holdFirstProvision = false;
    let releaseFirstProvision;
    const collector = withMetrics ? createConnectionMetrics() : null;
    const isEligible = (record) => {
      if (!agentsAvailable) return true; // 无 agents 服务时保守放行
      if (!record.project) return true;
      return activeAgents.some((a) => a.cwd === record.project);
    };
    const isGoverned = (record) => record.injectionMode !== 'session' && Boolean(record.project);

    const controller = createLazySpawnController(ctx, {
      provision: async (record, opts) => {
        if (holdFirstProvision && record.key === recProjB.key) {
          await new Promise((resolve) => { releaseFirstProvision = resolve; });
        }
        return provisionEntry(ctx, pluginConfig, record, grants, opts);
      },
      disable: (record) => disableEntry(ctx, pluginConfig, record),
      isEligibleAtStartup: isEligible,
      isGovernedByScope: isGoverned,
      metrics: collector,
      idleGraceMs: 20,
      pollIntervalMs: 5,
      requestTimeoutMs: 500,
      logger: { warn() {}, info() {} },
    });

    // 1. 启动门：proj-a 放行、proj-b 延迟、sess 休眠
    for (const rec of records) {
      if (controller.shouldProvisionAtStartup(rec)) {
        await provisionEntry(ctx, pluginConfig, rec, grants, {});
      } else {
        await controller.ensureDormantAtStartup(rec);
      }
    }

    // 2. 目录切换：/proj-a -> /proj-b（先释放失格 proj-a，再按新目录供给 proj-b）
    activeWorkspace = '/proj-b';
    activeAgents = [{ id: 'agent_a', cwd: activeWorkspace }];
    for (const rec of records) {
      if (isGoverned(rec) && !isEligible(rec)) {
        await controller.releaseIfIdle(rec, { immediate: true, reason: 'directory' });
      }
    }
    for (const rec of records) {
      if (rec.injectionMode !== 'session' && controller.isDormant(rec) && isEligible(rec)) {
        await controller.ensureProvisioned(rec, { reason: 'directory-change' });
      }
    }

    // 3. 无 agents 服务时触发检查：保守保留在跑连接，不误 disable
    agentsAvailable = false;
    for (const rec of records) {
      if (isGoverned(rec) && !isEligible(rec)) {
        await controller.releaseIfIdle(rec, { immediate: true, reason: 'directory' });
      }
    }
    agentsAvailable = true;

    // 4. 首次供给中切目录：proj-b 正在 inflight 时切走目录，触发 immediate release（应跳过），完成后再回收
    await controller.releaseIfIdle(recProjB, { immediate: true, reason: 'directory' });
    holdFirstProvision = true;
    const inflightTask = controller.ensureProvisioned(recProjB, { reason: 'directory-change' });
    await new Promise((r) => setTimeout(r, 10));
    activeWorkspace = '/proj-a';
    activeAgents = [{ id: 'agent_a', cwd: activeWorkspace }];
    await controller.releaseIfIdle(recProjB, { immediate: true, reason: 'directory' });
    releaseFirstProvision();
    await inflightTask;
    holdFirstProvision = false;
    for (const rec of records) {
      if (isGoverned(rec) && !isEligible(rec)) {
        await controller.releaseIfIdle(rec, { immediate: true, reason: 'directory' });
      }
    }

    // 5. session 销毁：全部会话清空，释放受管连接
    activeAgents = [];
    for (const rec of records) {
      if ((rec.injectionMode === 'session' || controller.isDeferred(rec)) && !isEligible(rec)) {
        await controller.releaseIfIdle(rec, { immediate: true, reason: 'disposed' });
      }
    }

    // 6. session -> always
    await controller.onModeChanged({ ...recSess, injectionMode: 'always' });

    controller.dispose();
    return { trace, collector };
  }

  const withoutMetrics = await runSequence({ withMetrics: false });
  const withMetrics = await runSequence({ withMetrics: true });

  assert.ok(withoutMetrics.trace.length >= 6);
  assert.deepEqual(withMetrics.trace, withoutMetrics.trace);
  // 确认接埋点版本确实采集到了指标
  const snap = withMetrics.collector.snapshot();
  assert.ok(snap['conn-proj-b'].provisionCount >= 2);
  assert.equal(snap['conn-sess'].provisionCount, 1);
});

test('apply Host 事件埋点：同名工具 A/B 逆序完成、嵌套调用、抛错后 final result、仅 result 拦截、无 result、重复 result', async () => {
  const rec = {
    key: 'conn-srv',
    connectorId: '__json__',
    kind: 'json',
    name: 'Srv',
    serverName: 'srv',
    transport: 'streamable-http',
    url: 'https://example.com/mcp',
    enabled: true,
    injectionMode: 'always',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const h = createApplyHarness({
    initialConnections: [rec],
    initialTools: ['mcp__srv__ping'],
  });
  await h.start();

  try {
    const m = h.getMetrics();
    assert.ok(m);

    // 1. 同名工具 A/B 逆序完成：A 未结束时 inFlight 始终为 1，全部结束后为 0
    let resolveA;
    let resolveB;
    const execA = { name: 'mcp__srv__ping', token: Symbol('A') };
    const execB = { name: 'mcp__srv__ping', token: Symbol('B') };
    const pA = h.dispatchExecute(execA, () => new Promise((r) => { resolveA = r; }));
    const pB = h.dispatchExecute(execB, () => new Promise((r) => { resolveB = r; }));
    assert.equal(m.snapshot()[rec.key].inFlight, 2);

    resolveB('b-ok');
    assert.equal(await pB, 'b-ok');
    h.emitResult(execB, { isError: false });
    // A 尚未结束，inFlight 必须始终为 1
    assert.equal(m.snapshot()[rec.key].inFlight, 1);

    resolveA('a-ok');
    assert.equal(await pA, 'a-ok');
    h.emitResult(execA, { isError: false });
    assert.equal(m.snapshot()[rec.key].inFlight, 0);
    assert.equal(m.snapshot()[rec.key].callCount, 2);

    // 2. 嵌套同名调用
    const execOuter = { name: 'mcp__srv__ping', token: Symbol('outer') };
    const execInner = { name: 'mcp__srv__ping', token: Symbol('inner') };
    const nestedRes = await h.dispatchExecute(execOuter, async () => {
      assert.equal(m.snapshot()[rec.key].inFlight, 1);
      const innerOut = await h.dispatchExecute(execInner, async () => {
        assert.equal(m.snapshot()[rec.key].inFlight, 2);
        return 'inner-ok';
      });
      h.emitResult(execInner, { isError: false });
      assert.equal(m.snapshot()[rec.key].inFlight, 1);
      return `outer(${innerOut})`;
    });
    assert.equal(nestedRes, 'outer(inner-ok)');
    h.emitResult(execOuter, { isError: false });
    assert.equal(m.snapshot()[rec.key].inFlight, 0);
    assert.equal(m.snapshot()[rec.key].callCount, 4);

    // 3. A 抛错后 Host 又发 final result：只结算一次，next() 恰执行一次，原异常原样透传
    let resolveBg;
    const execBg = { name: 'mcp__srv__ping', token: Symbol('bg') };
    const pBg = h.dispatchExecute(execBg, () => new Promise((r) => { resolveBg = r; }));

    const boom = new TypeError('upstream boom');
    let nextCalls = 0;
    const execErr = { name: 'mcp__srv__ping', token: Symbol('err') };
    let caught = null;
    try {
      await h.dispatchExecute(execErr, async () => {
        nextCalls += 1;
        throw boom;
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught, boom);
    assert.equal(nextCalls, 1);
    assert.equal(m.snapshot()[rec.key].inFlight, 1);
    assert.equal(m.snapshot()[rec.key].callCount, 5);

    // Host 随后把异常转成 final result 再发一次：不得吞掉 bg 的在途，也不得重复计 callCount
    h.emitResult(execErr, { isError: true });
    assert.equal(m.snapshot()[rec.key].inFlight, 1);
    assert.equal(m.snapshot()[rec.key].callCount, 5);
    assert.equal(m.snapshot()[rec.key].lastCallOk, false);

    // 4. A(bg) 在途时收到仅 result 的拦截/取消（无前置 execute 或无 token）：不得关闭在途
    h.emitResult({ name: 'mcp__srv__ping', callId: 'guard-intercepted' }, { isError: true });
    h.emitResult({ name: 'mcp__srv__ping' }, { isError: true });
    assert.equal(m.snapshot()[rec.key].inFlight, 1);
    assert.equal(m.snapshot()[rec.key].callCount, 5);

    resolveBg('bg-ok');
    await pBg;
    h.emitResult(execBg, { isError: false });
    assert.equal(m.snapshot()[rec.key].inFlight, 0);
    assert.equal(m.snapshot()[rec.key].callCount, 6);

    // 5. 成功但无 result：finally 已结算，inFlight 归零，stale 为 false
    const execNoRes = { name: 'mcp__srv__ping', token: Symbol('no-res') };
    assert.equal(await h.dispatchExecute(execNoRes, async () => 'done-without-result'), 'done-without-result');
    assert.equal(m.snapshot()[rec.key].inFlight, 0);
    assert.equal(m.snapshot()[rec.key].stale, false);
    assert.equal(m.snapshot()[rec.key].callCount, 7);

    // 6. 重复/迟到 result：不重复结算
    const execDup = { name: 'mcp__srv__ping', token: Symbol('dup') };
    await h.dispatchExecute(execDup, async () => 'dup-ok');
    h.emitResult(execDup, { isError: false });
    h.emitResult(execDup, { isError: false });
    h.emitResult(execDup, { isError: true });
    assert.equal(m.snapshot()[rec.key].inFlight, 0);
    assert.equal(m.snapshot()[rec.key].callCount, 8);
    assert.equal(m.snapshot()[rec.key].lastCallOk, true);

    // 拿不到可信身份（token / callId 都没有）时跳过采样，next 正常执行
    const noIdOut = await h.dispatchExecute({ name: 'mcp__srv__ping' }, async () => 'untracked-ok');
    assert.equal(noIdOut, 'untracked-ok');
    assert.equal(m.snapshot()[rec.key].callCount, 8);
  } finally {
    h.dispose();
    h.cleanupFiles();
  }
});

test('apply 冷启动两阶段样本口径：loader 完成不等价 ready；tools/change 到来才记 ready；persistRecord 失败不重复采样', async () => {
  const rec = {
    key: 'conn-startup',
    connectorId: '__json__',
    kind: 'json',
    name: 'Startup',
    serverName: 'startup_srv',
    transport: 'stdio',
    command: 'node',
    args: ['mock.js'],
    env: {},
    cwd: '',
    headers: {},
    enabled: true,
    injectionMode: 'always',
    lastError: 'old legacy error',
    auth: { mode: 'oauth', grantKey: 'g-legacy' },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const legacyGrant = {
    key: 'g-legacy',
    connectorId: '__json__',
    accessToken: 'tok',
    accessTokenExpiresAt: Date.now() + 3_600_000,
    legacySource: { pluginId: 'old-plugin' },
  };

  let failPut = false;
  const h = createApplyHarness({
    initialConnections: [rec],
    initialGrants: [legacyGrant],
    // provision 返回时故意尚未注册工具（模拟 failOnStartupError=false 时 loader 先返回）
    onProvision: async () => {},
    onConnectionsPut: () => {
      if (failPut) throw new Error('disk full during persistRecord');
    },
  });
  failPut = true;
  await h.start();

  try {
    const m = h.getMetrics();
    // loader 完成阶段已采样，但尚未看到工具就绪信号，故 coldStartP50Ms 为 null 且 persistRecord 失败未导致重复失败样本
    const beforeReady = m.snapshot()[rec.key];
    assert.ok(beforeReady.loaderP50Ms >= 0);
    assert.equal(beforeReady.coldStartP50Ms, null);
    assert.equal(beforeReady.provisionCount, 0);
    assert.equal(beforeReady.provisionFailures, 0);

    // 真实就绪信号到来：tools/change 通知 Host 注册了该 server 的工具
    h.toolSchemas.set('mcp__startup_srv__hello', { name: 'mcp__startup_srv__hello' });
    h.emitToolsChange({ added: ['mcp__startup_srv__hello'] });

    const afterReady = m.snapshot()[rec.key];
    assert.equal(afterReady.provisionCount, 1);
    assert.equal(afterReady.provisionFailures, 0);
    assert.ok(afterReady.coldStartP50Ms >= 0);
  } finally {
    h.dispose();
    h.cleanupFiles();
  }
});

test('两个隔离实例的 apply -> dispose：真实 $DSH_HOME 目标未被创建，每次调用只累计一份，卸载后旧回调不写盘', async () => {
  const prevDshHome = process.env.DSH_HOME;
  const fakeDshHome = mkdtempSync(join(tmpdir(), 'mcp-fake-dsh-home-'));
  const profile1 = mkdtempSync(join(tmpdir(), 'mcp-profile-1-'));
  const profile2 = mkdtempSync(join(tmpdir(), 'mcp-profile-2-'));
  process.env.DSH_HOME = fakeDshHome;

  const makeRec = () => ({
    key: 'conn-iso',
    connectorId: '__json__',
    kind: 'json',
    name: 'Iso',
    serverName: 'iso_srv',
    transport: 'streamable-http',
    url: 'https://example.com/iso',
    enabled: true,
    injectionMode: 'always',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const h1 = createApplyHarness({
    initialConnections: [makeRec()],
    initialTools: ['mcp__iso_srv__run'],
    profileDir: profile1,
    configOverrides: {
      __metricsPath: undefined,
      __sessionToolGrantsPath: undefined,
    },
  });
  const h2 = createApplyHarness({
    initialConnections: [makeRec()],
    initialTools: ['mcp__iso_srv__run'],
    profileDir: profile2,
    configOverrides: {
      __metricsPath: undefined,
      __sessionToolGrantsPath: undefined,
    },
  });

  try {
    await h1.start();
    await h2.start();

    const oldExecListener = h1.retainedListeners.get('tools/execute')?.[0];
    const oldResultListener = h1.retainedListeners.get('tools/result')?.[0];
    assert.equal(typeof oldExecListener, 'function');
    assert.equal(typeof oldResultListener, 'function');

    // 实例 1 调用 1 次
    const ex1 = { name: 'mcp__iso_srv__run', token: Symbol('1') };
    await h1.dispatchExecute(ex1, async () => 'r1');
    h1.emitResult(ex1, { isError: false });

    // 实例 2 调用 1 次
    const ex2 = { name: 'mcp__iso_srv__run', token: Symbol('2') };
    await h2.dispatchExecute(ex2, async () => 'r2');
    h2.emitResult(ex2, { isError: false });

    h1.dispose();
    h2.dispose();

    const p1File = join(profile1, 'storages', 'mcp_connector_metrics.json');
    const p2File = join(profile2, 'storages', 'mcp_connector_metrics.json');
    const realDshMetrics = join(fakeDshHome, 'storages', 'mcp_connector_metrics.json');

    // 真实 $DSH_HOME 目标未被创建
    assert.equal(existsSync(realDshMetrics), false);

    // 两个实例各自落盘，且每次调用只累计一份（callCount === 1）
    const d1 = JSON.parse(readFileSync(p1File, 'utf8'));
    const d2 = JSON.parse(readFileSync(p2File, 'utf8'));
    assert.equal(d1.connections['conn-iso'].callCount, 1);
    assert.equal(d2.connections['conn-iso'].callCount, 1);

    // 卸载后旧回调不得再改账本或写盘
    const m1Before = h1.getMetrics().snapshot()['conn-iso'].callCount;
    const rawBefore = readFileSync(p1File, 'utf8');
    const staleExec = { name: 'mcp__iso_srv__run', token: Symbol('after-dispose') };
    assert.equal(await oldExecListener(staleExec, async () => 'after-dispose-ok'), 'after-dispose-ok');
    oldResultListener(staleExec, { isError: false });
    assert.equal(h1.getMetrics().flush(p1File), false);
    assert.equal(h1.getMetrics().snapshot()['conn-iso'].callCount, m1Before);
    assert.equal(readFileSync(p1File, 'utf8'), rawBefore);
  } finally {
    h1.dispose();
    h2.dispose();
    h1.cleanupFiles();
    h2.cleanupFiles();
    rmSync(profile1, { recursive: true, force: true });
    rmSync(profile2, { recursive: true, force: true });
    rmSync(fakeDshHome, { recursive: true, force: true });
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  }
});
