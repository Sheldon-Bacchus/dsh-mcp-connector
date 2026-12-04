import test from 'node:test';
import assert from 'node:assert/strict';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

function createLazyHarness({ records, initialTools = [], provisionImpl, disableImpl, idleGraceMs = 40, pollIntervalMs = 10, requestTimeoutMs = 1000, sessionToolGrants } = {}) {
  const toolNames = new Set(initialTools);
  const agents = [];
  const restrictions = new Map();

  const agentA = {
    id: 'agent_a',
    ctx: {
      tools: {
        restrict({ deny }) {
          restrictions.set('agent_a', deny);
          return () => restrictions.delete('agent_a');
        },
      },
    },
  };
  const agentB = {
    id: 'agent_b',
    ctx: {
      tools: {
        restrict({ deny }) {
          restrictions.set('agent_b', deny);
          return () => restrictions.delete('agent_b');
        },
      },
    },
  };
  agents.push(agentA, agentB);

  const agentsSvc = {
    list: () => agents,
    get: (id) => agents.find((a) => a.id === id),
  };

  const toolsSvc = {
    definitions: () => [...toolNames].map((name) => ({ name })),
    guard: () => () => {},
    restrict: () => () => {},
  };

  let injectDisposed = 0;
  const ctx = {
    tools: toolsSvc,
    on: () => () => {},
    inject(deps, cb) {
      const cleanups = [];
      const scope = {
        effect: (fn) => {
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
          return cleanup;
        },
        on: () => () => {},
      };
      if (deps.includes('agents')) scope.agents = agentsSvc;
      if (deps.includes('tools')) scope.tools = toolsSvc;
      cb(scope);
      return () => {
        injectDisposed += 1;
        for (const fn of cleanups) fn();
      };
    },
  };

  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    isRecordVisible: () => true,
    isToolAllowed: () => true,
  });
  sessionInjection.mountAgents({ agents: agentsSvc, on: () => () => {} });

  const provisionedCalls = [];
  const disabledCalls = [];
  const warnings = [];

  const controller = createLazySpawnController(ctx, {
    provision: async (record, opts) => {
      provisionedCalls.push({ key: record.key, opts });
      if (provisionImpl) return provisionImpl(record, opts, toolNames);
    },
    disable: async (record) => {
      disabledCalls.push(record.key);
      if (disableImpl) return disableImpl(record, toolNames);
    },
    sessionInjection,
    sessionToolGrants,
    requestTimeoutMs,
    idleGraceMs,
    pollIntervalMs,
    logger: { warn: (msg) => warnings.push(msg) },
  });

  return {
    agentA,
    agentB,
    toolNames,
    sessionInjection,
    controller,
    provisionedCalls,
    disabledCalls,
    warnings,
    getInjectDisposed: () => injectDisposed,
  };
}

test('shouldProvisionAtStartup only allows always; session goes through ensureDormantAtStartup with 0 spawns', async () => {
  const sessionRec = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const alwaysRec = { key: 'k-repomix', serverName: 'repomix', injectionMode: 'always', enabled: true };
  const defaultRec = { key: 'k-default', serverName: 'default-srv', enabled: true };

  const h = createLazyHarness({
    records: [sessionRec, alwaysRec, defaultRec],
    disableImpl: async (rec) => {
      if (rec.key === 'k-err') throw new Error('disable boom');
    },
  });

  assert.equal(h.controller.shouldProvisionAtStartup(alwaysRec), true);
  assert.equal(h.controller.shouldProvisionAtStartup(defaultRec), true);
  assert.equal(h.controller.shouldProvisionAtStartup(sessionRec), false);

  await h.controller.ensureDormantAtStartup(sessionRec);
  assert.equal(h.provisionedCalls.length, 0);
  assert.deepEqual(h.disabledCalls, ['k-tmdb']);
  assert.equal(h.controller.isDormant(sessionRec), true);
  assert.equal(h.controller.isDormant(alwaysRec), false);

  // ensureDormantAtStartup must not throw fatal errors if disable fails
  const errRec = { key: 'k-err', serverName: 'err-srv', injectionMode: 'session', enabled: true };
  await h.controller.ensureDormantAtStartup(errRec);
  assert.equal(h.controller.isDormant(errRec), true);
  assert.equal(h.warnings.length, 1);

  h.controller.dispose();
  h.sessionInjection.dispose();
});

test('ensureProvisioned deduplicates concurrent calls (single-flight), waits for tools, and isolates timeout', async () => {
  const tmdb = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const slow = { key: 'k-slow', serverName: 'slow', injectionMode: 'session', enabled: true };
  const records = [tmdb, slow];

  const h = createLazyHarness({
    records,
    pollIntervalMs: 10,
    provisionImpl: async (record, _opts, toolNames) => {
      if (record.key === 'k-tmdb') {
        setTimeout(() => {
          toolNames.add('mcp__tmdb__search');
          toolNames.add('mcp__tmdb__detail');
        }, 25);
      }
      // k-slow never registers tools -> triggers timeout
    },
  });

  await h.controller.ensureDormantAtStartup(tmdb);
  await h.controller.ensureDormantAtStartup(slow);

  // Concurrent calls for k-tmdb must share a single provision call
  const [res1, res2] = await Promise.all([
    h.controller.ensureProvisioned(tmdb, { timeoutMs: 500 }),
    h.controller.ensureProvisioned(tmdb, { timeoutMs: 500 }),
  ]);
  assert.deepEqual(res1, { provisioned: true, toolCount: 2 });
  assert.deepEqual(res2, { provisioned: true, toolCount: 2 });
  assert.equal(h.provisionedCalls.filter((c) => c.key === 'k-tmdb').length, 1);
  assert.equal(h.controller.isDormant(tmdb), false);

  // Subsequent call when tools already exist returns immediately with provisioned: false
  const res3 = await h.controller.ensureProvisioned(tmdb);
  assert.deepEqual(res3, { provisioned: false, toolCount: 2 });
  assert.equal(h.provisionedCalls.filter((c) => c.key === 'k-tmdb').length, 1);

  // Timeout keeps slow dormant and throws clear error
  await assert.rejects(
    () => h.controller.ensureProvisioned(slow, { timeoutMs: 45 }),
    /Timed out after 45ms waiting for tools of "slow"/,
  );
  assert.equal(h.controller.isDormant(slow), true);

  h.controller.dispose();
  h.sessionInjection.dispose();
});

test('releaseIfIdle enforces cross-session reference counting and grace-period disable', async () => {
  const tmdb = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const alwaysRec = { key: 'k-always', serverName: 'always-srv', injectionMode: 'always', enabled: true };
  const h = createLazyHarness({
    records: [tmdb, alwaysRec],
    initialTools: ['mcp__tmdb__search'],
    idleGraceMs: 40,
    disableImpl: async (_rec, toolNames) => {
      toolNames.delete('mcp__tmdb__search');
    },
  });

  // always mode never releases
  const alwaysRes = await h.controller.releaseIfIdle(alwaysRec);
  assert.deepEqual(alwaysRes, { released: false, reason: 'always' });

  // Both agentA and agentB activate tmdb
  h.sessionInjection.activate(h.agentA, {
    connectionKey: tmdb.key,
    publicNames: ['mcp__tmdb__search'],
    expectedRevision: h.sessionInjection.status(h.agentA).revision,
    confirmed: true,
  });
  h.sessionInjection.activate(h.agentB, {
    connectionKey: tmdb.key,
    publicNames: ['mcp__tmdb__search'],
    expectedRevision: h.sessionInjection.status(h.agentB).revision,
    confirmed: true,
  });

  // agentA drops -> refCount=1 (agentB still active), must NOT release
  h.sessionInjection.deactivate(h.agentA, {
    expectedRevision: h.sessionInjection.status(h.agentA).revision,
    connectionKey: tmdb.key,
  });
  const afterADrop = await h.controller.releaseIfIdle(tmdb);
  assert.deepEqual(afterADrop, { released: false, refCount: 1 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.disabledCalls.length, 0);
  assert.equal(h.controller.isDormant(tmdb), false);

  // agentB also drops -> refCount=0, schedules grace timer then disables
  h.sessionInjection.deactivate(h.agentB, {
    expectedRevision: h.sessionInjection.status(h.agentB).revision,
    connectionKey: tmdb.key,
  });
  const afterBDrop = await h.controller.releaseIfIdle(tmdb);
  assert.equal(afterBDrop.released, false);
  assert.equal(afterBDrop.scheduled, true);
  assert.equal(afterBDrop.refCount, 0);
  assert.equal(h.disabledCalls.length, 0);

  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(h.disabledCalls, ['k-tmdb']);
  assert.equal(h.controller.isDormant(tmdb), true);

  h.controller.dispose();
  h.sessionInjection.dispose();
  assert.equal(h.getInjectDisposed(), 1);
});

test('onModeChanged provisions on session->always and immediately disables on always->session', async () => {
  const rec = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  const records = [rec];
  const h = createLazyHarness({
    records,
    provisionImpl: async (_r, _opts, toolNames) => {
      toolNames.add('mcp__tmdb__search');
    },
    disableImpl: async (_r, toolNames) => {
      toolNames.delete('mcp__tmdb__search');
    },
  });

  await h.controller.ensureDormantAtStartup(rec);
  assert.equal(h.controller.isDormant(rec), true);

  // session -> always
  rec.injectionMode = 'always';
  await h.controller.onModeChanged(rec);
  assert.equal(h.provisionedCalls.length, 1);
  assert.equal(h.controller.isDormant(rec), false);
  assert.equal(h.toolNames.has('mcp__tmdb__search'), true);

  // always -> session
  rec.injectionMode = 'session';
  await h.controller.onModeChanged(rec);
  assert.deepEqual(h.disabledCalls, ['k-tmdb', 'k-tmdb']);
  assert.equal(h.controller.isDormant(rec), true);
  assert.equal(h.toolNames.has('mcp__tmdb__search'), false);

  h.controller.dispose();
  h.sessionInjection.dispose();
});

test('onProvisioned fires on wakeup and session->always, onDormant fires on idle/session release, and verifyZeroToolReady unblocks 0-tool stdio', async () => {
  const rec = { key: 'k-zero', serverName: 'zero-srv', transport: 'stdio', injectionMode: 'session', enabled: true };
  const provisionedEvents = [];
  const dormantEvents = [];
  const toolNames = new Set();
  const agents = [];
  const agentsSvc = { list: () => agents, get: () => undefined };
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
  const sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => [rec],
    isRecordVisible: () => true,
    isToolAllowed: () => true,
  });
  sessionInjection.mountAgents({ agents: agentsSvc, on: () => () => {} });

  const controller = createLazySpawnController(ctx, {
    provision: async () => {},
    disable: async () => {},
    sessionInjection,
    verifyZeroToolReady: async (target) => target.key === 'k-zero',
    onProvisioned: async (target, info) => provisionedEvents.push({ key: target.key, info }),
    onDormant: async (target) => dormantEvents.push(target.key),
    idleGraceMs: 20,
    pollIntervalMs: 10,
    requestTimeoutMs: 500,
  });

  await controller.ensureDormantAtStartup(rec);
  assert.equal(controller.isDormant(rec), true);

  // 0-tool stdio server resolves cleanly via verifyZeroToolReady without timeout
  const wakeRes = await controller.ensureProvisioned(rec, { timeoutMs: 200 });
  assert.deepEqual(wakeRes, { provisioned: true, toolCount: 0, initialized: true });
  assert.equal(controller.isDormant(rec), false);
  assert.equal(provisionedEvents.length, 1);
  assert.equal(provisionedEvents[0].info.initialized, true);

  // Idle release puts it back to dormant and notifies onDormant
  await controller.releaseIfIdle(rec, { immediate: true });
  assert.equal(controller.isDormant(rec), true);
  assert.deepEqual(dormantEvents, ['k-zero']);

  // Mode change session -> always wakes and triggers onProvisioned
  rec.injectionMode = 'always';
  await controller.onModeChanged(rec);
  assert.equal(controller.isDormant(rec), false);
  assert.equal(provisionedEvents.length, 2);
  assert.equal(provisionedEvents[1].info.modeChanged, true);

  // Mode change always -> session immediately releases when idle and triggers onDormant
  rec.injectionMode = 'session';
  await controller.onModeChanged(rec);
  assert.equal(controller.isDormant(rec), true);
  assert.deepEqual(dormantEvents, ['k-zero', 'k-zero']);

  controller.dispose();
  sessionInjection.dispose();
});

test('P0-1: releaseIfIdle never tears down a session connection that still has persisted tool grants', async () => {
  const tmdb = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  let hasPersisted = true;
  const h = createLazyHarness({
    records: [tmdb],
    initialTools: ['mcp__tmdb__search'],
    idleGraceMs: 30,
    sessionToolGrants: {
      hasPersistedGrantsForConnection: (key) => hasPersisted && key === tmdb.key,
      hasActiveGrantForConnection: () => false,
    },
    disableImpl: async (_rec, toolNames) => {
      toolNames.delete('mcp__tmdb__search');
    },
  });

  // No agent activation, but a persisted single-tool grant keeps one reference alive.
  const held = await h.controller.releaseIfIdle(tmdb);
  assert.equal(held.released, false);
  assert.equal(held.refCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.disabledCalls.length, 0);
  assert.equal(h.controller.isDormant(tmdb), false);

  // Once the last persisted grant is gone, the normal grace-period release applies.
  hasPersisted = false;
  const released = await h.controller.releaseIfIdle(tmdb, { immediate: true });
  assert.equal(released.released, true);
  assert.deepEqual(h.disabledCalls, ['k-tmdb']);
  assert.equal(h.controller.isDormant(tmdb), true);

  h.controller.dispose();
  h.sessionInjection.dispose();
});
