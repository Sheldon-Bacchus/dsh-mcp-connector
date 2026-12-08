import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { createToolCatalogRecord, toolCatalogCacheView } from '../lib/tool-catalog-cache.js';
import { createColdTargetGate } from '../lib/cold-warm.js';
import { listMcpTools } from '../lib/mcp-http.js';
import { probeStdioInitialization } from '../lib/mcp-validation.js';
import { buildEntryConfig, provision } from '../lib/mcp-provision.js';
import { registerTools } from '../lib/tools.js';

const target = { connectionKey: 'fixture', publicName: 'mcp__fixture__read' };

test('warm is a single global, non-forwarding tool in both registration modes', async () => {
  for (const compact of [false, true]) {
    const registry = new Map();
    const calls = [];
    const dispose = registerTools({ tools: { register(def) {
      assert.ok(!registry.has(def.name));
      registry.set(def.name, def);
      return () => registry.delete(def.name);
    } } }, { warm(args, execution) {
      calls.push({ args, execution });
      return { ready: true, nextInferenceBoundary: true };
    } }, { compact });
    const warm = registry.get('mcp_connector_warm');
    assert.deepEqual(warm.parameters.required, ['connectionKey', 'publicName']);
    assert.equal(warm.parameters.additionalProperties, false);
    assert.equal([...registry.keys()].some((name) => name.startsWith('mcp__')), false);
    assert.equal((await warm.execute({ ...target, payload: {} }, {})).code, 'INVALID_ARGUMENTS');
    const execution = { agent: {} };
    assert.deepEqual(await warm.execute(target, execution), { ready: true, nextInferenceBoundary: true });
    assert.deepEqual(calls, [{ args: target, execution }]);
    dispose();
    assert.equal(registry.size, 0);
  }
});

const rejectionGates = [
  ['mismatched ownership', 'CONNECTION_NOT_FOUND', { resolved: 'other' }],
  ['ambiguous ownership', 'CONNECTION_NOT_FOUND', { ambiguous: true }],
  ['disabled connection', 'CONNECTION_DISABLED', { enabled: false }],
  ['missing agent', 'SCOPE_DENIED', { agent: null }],
  ['out-of-scope agent', 'SCOPE_DENIED', { visible: false }],
  ['governance deny', 'GOVERNANCE_DENIED', { allowed: false }],
  ['missing grant', 'ACTIVATION_REQUIRED', { granted: false }],
];

for (const [name, code, options] of rejectionGates) {
  test(`cold gate rejects ${name} before Host observation or provision`, async () => {
    const { resolved = target.connectionKey, ambiguous, enabled = true,
      agent = {}, visible = true, allowed = true, granted = true } = options;
    const record = { key: target.connectionKey, serverName: 'fixture', injectionMode: 'session', enabled };
    const records = ambiguous ? [record, { ...record, key: 'duplicate' }] : [record];
    let clears = 0, reads = 0, provisions = 0;
    const gate = createColdTargetGate({
      getRecord: () => record, getRecords: () => records, clearNegativeIndex: () => ++clears,
      resolveConnectionKey: () => { assert.ok(clears); return resolved; },
      isVisible: () => visible, isAllowed: () => allowed, isAuthorized: () => granted,
    });
    const controller = createLazySpawnController({ tools: { definitions() { reads++; return []; } } }, {
      provision() { provisions++; },
    });
    try {
      const result = await controller.ensureProvisioned(record, {
        targetPublicName: target.publicName, generation: controller.configEpoch(record.key),
        check: () => gate(target, agent),
      });
      assert.equal(result.code, code);
      assert.equal(reads, 0);
      assert.equal(provisions, 0);
    } finally { controller.dispose(); }
  });
}


function makePreciseHarness({ provision, list }) {
  const record = { key: 'fixture', serverName: 'fixture', enabled: true, injectionMode: 'session' };
  const definitions = new Map();
  let allowed = true;
  let count = 0;
  const controller = createLazySpawnController({ tools: { definitions: () => [...definitions.values()] } }, {
    pollIntervalMs: 1,
    provision: (record, options) => controller.runConnectionTransition(record.key, async () => {
      if (!options.authorize()) throw new Error('cancelled or stale');
      controller.noteProvision(record.key);
      options.capturePrevious(controller.provisionEpoch(record.key));
      count++;
      await provision(definitions, count);
    }),
    listCurrentTools: list,
  });
  return {
    controller, definitions, record, provisions: () => count, revoke() { allowed = false; },
    ensure(publicName = target.publicName, timeoutMs = 100, signal) {
      return controller.ensureProvisioned(record, { targetPublicName: publicName, timeoutMs, signal,
        generation: controller.configEpoch(record.key), check: () => allowed ? { ok: true, record } : { ok: false, code: 'ACTIVATION_REQUIRED' } });
    },
  };
}

test('precise readiness requires new object identity, not a count or a successful list alone', async () => {
  const existing = { name: target.publicName };
  const h = makePreciseHarness({ provision() {}, list: async () => [{ name: 'read' }] });
  h.definitions.set(target.publicName, existing);
  try {
    assert.equal((await h.ensure(target.publicName, 15)).code, 'PROVISION_TIMEOUT');
    assert.equal(h.definitions.get(target.publicName), existing);
    assert.equal(h.provisions(), 1);
  } finally { h.controller.dispose(); }
});

test('single-flight shares a baseline, keeps individual decisions, and serializes a new configuration generation', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let loaderInFlight = 0, maxLoaderInFlight = 0;
  const h = makePreciseHarness({
    async provision(defs, number) {
      maxLoaderInFlight = Math.max(maxLoaderInFlight, ++loaderInFlight);
      if (number === 1) { entered.resolve(); await release.promise; }
      defs.set(target.publicName, { name: target.publicName });
      loaderInFlight--;
    },
    list: async () => [{ name: 'read' }],
  });
  try {
    const first = h.ensure();
    await entered.promise;
    const second = h.ensure('mcp__fixture__gone');
    h.controller.invalidateConfig(h.record.key);
    const third = h.ensure();
    const fourth = h.ensure('mcp__fixture__gone');
    release.resolve();
    assert.equal((await first).code, 'GENERATION_CHANGED');
    assert.equal((await second).code, 'GENERATION_CHANGED');
    assert.equal((await third).ok, true);
    const missing = await fourth;
    assert.equal(missing.code, 'PROVISION_TIMEOUT');
    assert.equal(missing.detail.source, 'host-registered');
    assert.equal(missing.detail.unobserved, true);
    assert.equal(h.provisions(), 2);
    assert.equal(maxLoaderInFlight, 1);
  } finally { release.resolve(); h.controller.dispose(); }
});

test('no Host registration, revoked authority, cancellation and dispose all prevent readiness', async () => {
  let probes = 0;
  const zero = makePreciseHarness({ provision() {}, list: async () => { probes++; return []; } });
  try {
    const missing = await zero.ensure();
    assert.equal(missing.code, 'PROVISION_TIMEOUT');
    assert.equal(missing.detail.source, 'host-registered');
    assert.equal(missing.detail.unobserved, true);
    assert.equal(probes, 0);
  }
  finally { zero.controller.dispose(); }
  for (const action of ['revoke', 'abort', 'dispose']) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const abort = new AbortController();
    const h = makePreciseHarness({
      async provision(defs) { entered.resolve(); await release.promise; defs.set(target.publicName, { name: target.publicName }); },
      list: async () => [{ name: 'read' }],
    });
    const task = h.ensure(target.publicName, 100, abort.signal);
    await entered.promise;
    if (action === 'revoke') h.revoke();
    if (action === 'abort') abort.abort();
    if (action === 'dispose') h.controller.dispose();
    release.resolve();
    assert.equal((await task).code, action === 'revoke' ? 'ACTIVATION_REQUIRED' : 'PROVISION_FAILED');
    await delay(0);
    h.controller.dispose();
  }
});

test('catalog verification hashes the full original list and does not certify projected schemas', () => {
  const record = { key: 'fixture', connectorId: 'fixture', serverName: 'fixture' };
  const raw = Array.from({ length: 513 }, (_, i) => ({ name: `tool-${i}` }));
  const catalog = createToolCatalogRecord(record, raw, 10);
  assert.equal(catalog.complete, true);
  assert.equal(catalog.truncated, true);
  assert.equal(catalog.tools.length, 512);
  assert.notEqual(catalog.toolsListHash, createToolCatalogRecord(record, raw.slice(0, 512), 10).toolsListHash);
  assert.equal(toolCatalogCacheView(catalog, 11).stale, false);
  assert.equal(toolCatalogCacheView(catalog, 12, 1).stale, true);
  const projected = createToolCatalogRecord(record, raw, 10, { complete: false });
  assert.equal(toolCatalogCacheView(projected, 10).lastVerifiedAt, null);
  assert.equal(toolCatalogCacheView(projected, 10).toolsListHash, null);
  assert.equal(toolCatalogCacheView(projected, 10).stale, true);
});


test('cold preview reads cache only, reports truncation and does not revive expired or deleted activations', () => {
  const record = { key: 'fixture', serverName: 'fixture', injectionMode: 'session' };
  const agent = { id: 'session', ctx: { tools: { restrict: () => () => {} } } };
  let registered = [], at = 10, toolsChanged;
  const tools = { definitions: () => registered.map((name) => ({ name })), guard: () => () => {}, restrict: () => () => {} };
  const injection = createSessionToolInjectionController({ tools }, {
    getRecords: () => [record],
    getCachedTools: () => ({ publicNames: [target.publicName], truncated: true, stale: true }),
    now: () => at,
  });
  injection.mountAgents({ agents: { list: () => [agent] }, on(event, listener) {
    if (event === 'tools/change') toolsChanged = listener;
    return () => {};
  } });
  try {
    const request = { connectionKey: target.connectionKey, publicNames: [target.publicName], ttlMinutes: 1, expectedRevision: 0, confirmed: true };
    const plan = injection.previewActivation(agent, request);
    assert.equal(plan.baseRevision, 0);
    assert.equal(plan.stale, true);
    assert.equal(injection.previewActivation(agent, { ...request, publicNames: ['mcp__fixture__uncached'] }).code, 'CATALOG_INCOMPLETE');
    registered = [target.publicName];
    assert.equal(injection.activate(agent, request).activeCount, 1);
    at += 60_000;
    assert.equal(injection.previewActivation(agent, request).stale, true);
    assert.equal(injection.inspect(target.publicName, agent).active, false);
    assert.equal(injection.status(agent).activeCount, 0);
    assert.equal(injection.activate(agent, { ...request, expectedRevision: 2 }).activeCount, 1);
    registered = [];
    toolsChanged();
    assert.equal(injection.inspect(target.publicName, agent).active, false);
    assert.equal(injection.previewActivation(agent, request).stale, true);
    registered = [target.publicName];
    toolsChanged();
    assert.equal(injection.status(agent).activeCount, 0);
  } finally { injection.dispose(); }
});

test('P1-1: cancelled targetFlight flushes pendingProvisionReleases and disables abandoned mount', async () => {
  const record = { key: 'k-warm-cancel', serverName: 'warmcancel', enabled: true, injectionMode: 'session' };
  const definitions = new Map();
  let disableCount = 0;
  const provEntered = Promise.withResolvers();
  const provRelease = Promise.withResolvers();
  const controller = createLazySpawnController({ tools: { definitions: () => [...definitions.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      provEntered.resolve();
      await provRelease.promise;
      definitions.set(target.publicName.replace('fixture', 'warmcancel'), { name: 'mcp__warmcancel__read' });
    }),
    disable: async () => {
      disableCount += 1;
      definitions.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    assert.equal(controller.isDormant(record), true);
    disableCount = 0;

    const abort = new AbortController();
    const wakePromise = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__warmcancel__read',
      timeoutMs: 200,
      generation: controller.configEpoch(record.key),
      check: () => ({ ok: true, record }),
      signal: abort.signal,
    });
    await provEntered.promise;
    assert.equal(controller.isProvisioning(record), true);

    const releaseRes = await controller.releaseIfIdle(record, {
      immediate: true,
      reason: 'disposed',
      deferIfProvisioning: true,
    });
    assert.deepEqual(releaseRes, { released: false, reason: 'inflight' });

    abort.abort();
    const wakeOutcome = await wakePromise;
    assert.equal(wakeOutcome.code, 'PROVISION_FAILED');

    provRelease.resolve();
    await delay(20);
    assert.equal(controller.isProvisioning(record), false);
    assert.equal(disableCount, 1, 'cancelled targetFlight must flush deferred disable');
    assert.equal(controller.isDormant(record), true);
  } finally {
    provRelease.resolve();
    controller.dispose();
  }
});

test('P1-2: active call lease blocks runConnectionTransition and releaseIfIdle until endCall', async () => {
  const record = { key: 'k-lease-guard', serverName: 'leaseguard', enabled: true, injectionMode: 'always' };
  const events = [];
  const controller = createLazySpawnController({ tools: { definitions: () => [] } }, {
    getRecord: (key) => (key === record.key ? record : null),
    getInFlightCount: () => 0,
    isGovernedByScope: () => true,
    isEligibleAtStartup: () => false,
    disable: async () => { events.push('disable'); },
  });
  try {
    const lease = controller.beginCall(record.key, controller.getCallLifecycle(record.key));
    assert.ok(lease, 'must acquire call lease');

    let transitionRan = false;
    const transitionPromise = controller.runConnectionTransition(record.key, () => {
      transitionRan = true;
      events.push('transition');
    });
    const relRes = await controller.releaseIfIdle(record, { immediate: true, reason: 'disposed' });
    assert.equal(relRes.released, false);
    assert.equal(relRes.reason, 'inflight');
    assert.equal(relRes.inFlight, 1, 'readInFlight must see active lease even when metrics count is 0');

    await delay(15);
    assert.equal(transitionRan, false, 'runConnectionTransition must wait for active call lease');
    assert.deepEqual(events, []);

    assert.equal(controller.endCall(lease, 'completed'), true);
    await transitionPromise;
    assert.equal(transitionRan, true);
    const settled = await controller.notifyCallSettled(record);
    assert.equal(settled.released, true);
    assert.deepEqual(events, ['transition', 'disable']);
  } finally {
    controller.dispose();
  }
});

test('P2-2: listMcpTools and probeStdioInitialization reject invalid non-string pagination cursors uniformly', async () => {
  for (const badCursor of [false, 0, 123, {}]) {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const msg = JSON.parse(body || '{}');
        if (msg.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
          return;
        }
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'partial_tool' }], nextCursor: badCursor },
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    try {
      await assert.rejects(
        listMcpTools({
          key: 'http-bad-cursor',
          serverName: 'badhttp',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${addr.port}/mcp`,
        }, { timeoutMs: 2000, retryCount: 0 }),
        /非法分页游标/,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const script = [
      'let buf = "";',
      'process.stdin.on("data", (d) => {',
      '  buf += d.toString("utf8");',
      '  while (true) {',
      '    const idx = buf.indexOf("\\n");',
      '    if (idx === -1) break;',
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }) + "\\n");',
      `    if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "partial_tool" }], nextCursor: ${JSON.stringify(badCursor)} } }) + "\\n");`,
      '  }',
      '});',
    ].join('');
    const stdioRes = await probeStdioInitialization({
      key: 'stdio-bad-cursor',
      serverName: 'badstdio',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', script],
    }, { timeoutMs: 3000 });
    assert.equal(stdioRes.ok, false, `stdio probe must reject nextCursor=${JSON.stringify(badCursor)}`);
    assert.equal(stdioRes.kind, 'tool-list');
  }
});

test('P1-1: targetFlight disables abandoned mount on tool verification timeout and across chained cancelled flights', async () => {
  // Case A: provision completes while dormant, target tool never appears -> PROVISION_TIMEOUT must disable abandoned mount
  const record = { key: 'k-warm-timeout', serverName: 'warmtimeout', enabled: true, injectionMode: 'session' };
  const defs = new Map();
  let disableCount = 0;
  const controller = createLazySpawnController({ tools: { definitions: () => [...defs.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      // Host mounts server (with other tool), but target tool was removed on server
      defs.set('mcp__warmtimeout__other', { name: 'mcp__warmtimeout__other' });
    }),
    disable: async () => {
      disableCount += 1;
      defs.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    disableCount = 0;
    const outcome = await controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__warmtimeout__missing',
      timeoutMs: 30,
      generation: controller.configEpoch(record.key),
      check: () => ({ ok: true, record }),
    });
    assert.equal(outcome.code, 'PROVISION_TIMEOUT');
    await delay(20);
    assert.equal(disableCount, 1, 'unverified targetFlight timeout must disable dormant mount');
    assert.equal(controller.isDormant(record), true);
  } finally {
    controller.dispose();
  }

  // Case B: flight1 cancelled after starting provision, replaced by flight2, flight2 cancelled before flight1 finishes
  const record2 = { key: 'k-warm-chain', serverName: 'warmchain', enabled: true, injectionMode: 'session' };
  const defs2 = new Map();
  let disableCount2 = 0;
  const prov1Entered = Promise.withResolvers();
  const prov1Release = Promise.withResolvers();
  const controller2 = createLazySpawnController({ tools: { definitions: () => [...defs2.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record2.key ? record2 : null),
    provision: (rec, opts) => controller2.runConnectionTransition(rec.key, async () => {
      controller2.noteProvision(rec.key);
      opts.capturePrevious?.(controller2.provisionEpoch(rec.key));
      prov1Entered.resolve();
      await prov1Release.promise;
      defs2.set('mcp__warmchain__ping', { name: 'mcp__warmchain__ping' });
    }),
    disable: async () => {
      disableCount2 += 1;
      defs2.clear();
    },
  });
  try {
    await controller2.ensureDormantAtStartup(record2);
    disableCount2 = 0;
    const abort1 = new AbortController();
    const wake1 = controller2.ensureProvisioned(record2, {
      targetPublicName: 'mcp__warmchain__ping',
      timeoutMs: 200,
      generation: controller2.configEpoch(record2.key),
      check: () => ({ ok: true, record: record2 }),
      signal: abort1.signal,
    });
    await prov1Entered.promise;

    abort1.abort();
    assert.equal((await wake1).code, 'PROVISION_FAILED');

    const abort2 = new AbortController();
    const wake2 = controller2.ensureProvisioned(record2, {
      targetPublicName: 'mcp__warmchain__ping',
      timeoutMs: 200,
      generation: controller2.configEpoch(record2.key),
      check: () => ({ ok: true, record: record2 }),
      signal: abort2.signal,
    });
    abort2.abort();
    assert.equal((await wake2).code, 'PROVISION_FAILED');

    prov1Release.resolve();
    await delay(25);
    assert.equal(controller2.isProvisioning(record2), false);
    assert.equal(disableCount2, 1, 'chained cancelled flight2 must still clean up flight1 Host mount');
    assert.equal(controller2.isDormant(record2), true);
  } finally {
    prov1Release.resolve();
    controller2.dispose();
  }
});

test('P1-2/P2: dispose rejects waiting runConnectionTransition without executing queued action', async () => {
  const controller = createLazySpawnController({ tools: { definitions: () => [] } }, {});
  const lease = controller.beginCall('k-disp', controller.getCallLifecycle('k-disp'));
  assert.ok(lease);
  let actionCalled = false;
  const transPromise = controller.runConnectionTransition('k-disp', () => {
    actionCalled = true;
  });
  await delay(10);
  controller.dispose();
  await assert.rejects(transPromise, /disposed/);
  assert.equal(actionCalled, false, 'disposed controller must not invoke queued transition action');
  controller.endCall(lease, 'cancelled');
});

test('P1: buildEntryConfig passes startupTimeoutMs for streamable-http when specified', () => {
  const rec = { key: 'http-1', serverName: 'http1', transport: 'streamable-http', url: 'https://mcp.example.test/mcp' };
  assert.equal('startupTimeoutMs' in buildEntryConfig(rec, new Map()), false);
  assert.equal(buildEntryConfig(rec, new Map(), { startupTimeoutMs: 4321 }).startupTimeoutMs, 4321);
});

test('P1-1: handoff window between finished timed-out flight1 and immediately cancelled flight2 cleans up mount', async () => {
  const record = { key: 'k-warm-handoff', serverName: 'warmhandoff', enabled: true, injectionMode: 'session' };
  const defs = new Map();
  let disableCount = 0;
  const controller = createLazySpawnController({ tools: { definitions: () => [...defs.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      defs.set('mcp__warmhandoff__other', { name: 'mcp__warmhandoff__other' });
    }),
    disable: async () => {
      disableCount += 1;
      defs.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    disableCount = 0;

    // flight1 mounts Host but target tool is missing -> times out, cleans targetFlights, queues scheduleLateProvisionDisable
    const res1 = await controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__warmhandoff__missing',
      timeoutMs: 25,
      generation: controller.configEpoch(record.key),
      check: () => ({ ok: true, record }),
    });
    assert.equal(res1.code, 'PROVISION_TIMEOUT');

    // Immediately (before scheduleLateProvisionDisable microtask runs) start flight2 and cancel it before provision
    const abort2 = new AbortController();
    const wake2 = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__warmhandoff__missing',
      timeoutMs: 100,
      generation: controller.configEpoch(record.key),
      check: () => ({ ok: true, record }),
      signal: abort2.signal,
    });
    abort2.abort();
    const res2 = await wake2;
    assert.equal(res2.code, 'PROVISION_FAILED');

    await delay(25);
    assert.equal(controller.isProvisioning(record), false);
    assert.equal(disableCount, 1, 'flight2 cancelling before provision must still clean up flight1 mount');
    assert.equal(controller.isDormant(record), true);
  } finally {
    controller.dispose();
  }
});

test('P2-1: provision clears stale startupTimeoutMs when updating existing entry without startupTimeoutMs', async () => {
  const rec = { key: 'http-clear', serverName: 'httpclear', transport: 'streamable-http', url: 'https://mcp.example.test/mcp', enabled: true };
  const entries = new Map();
  const updates = [];
  const ctx = {
    loader: {
      resolve: (id) => {
        const found = entries.get(id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
      create: async (entry) => {
        entries.set(entry.id, { id: entry.id, disabled: entry.disabled, options: { config: entry.config } });
      },
      update: async (id, patch) => {
        const cur = entries.get(id);
        const cfg = patch.config ?? cur.options.config;
        const disabled = patch.disabled ?? cur.disabled;
        entries.set(id, { id, disabled, options: { config: cfg } });
        updates.push(structuredClone(cfg));
      },
    },
  };
  await provision(ctx, { entryPrefix: 'mcp' }, rec, new Map(), { startupTimeoutMs: 5000 });
  await provision(ctx, { entryPrefix: 'mcp' }, rec, new Map(), {});
  assert.equal(updates.length, 1);
  assert.equal('startupTimeoutMs' in updates[0], false, 'subsequent provision without startupTimeoutMs must clear inherited value');
});

test('P1: beginActivationHold blocks premature immediate release until last concurrent hold settles', async () => {
  const record = { key: 'k-act-hold', serverName: 'acthold', enabled: true, injectionMode: 'session' };
  const defs = new Map();
  let disableCount = 0;
  const controller = createLazySpawnController({ tools: { definitions: () => [...defs.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      defs.set('mcp__acthold__ping', { name: 'mcp__acthold__ping' });
    }),
    disable: async () => {
      disableCount += 1;
      defs.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    disableCount = 0;

    const releaseA = controller.beginActivationHold(record);
    const releaseB = controller.beginActivationHold(record);
    const wake = await controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__acthold__ping',
      timeoutMs: 100,
      generation: controller.configEpoch(record.key),
      check: () => ({ ok: true, record }),
    });
    assert.equal(wake.ok, true);

    releaseA();
    releaseA(); // idempotent double-release must not drop hold B
    const whileBHeld = await controller.releaseIfIdle(record, {
      immediate: true,
      reason: 'activate-aborted',
      verifyEligibility: true,
      deferIfProvisioning: true,
    });
    assert.equal(whileBHeld.released, false);
    assert.equal(whileBHeld.refCount, 1);
    assert.equal(disableCount, 0);

    releaseB();
    const afterAllReleased = await controller.releaseIfIdle(record, {
      immediate: true,
      reason: 'activate-aborted',
      verifyEligibility: true,
      deferIfProvisioning: true,
    });
    assert.equal(afterAllReleased.released, true);
    assert.equal(disableCount, 1);
    assert.equal(controller.isDormant(record), true);
  } finally {
    controller.dispose();
  }
});

test('P1: shared targetFlight succeeds for later caller B after earlier caller A times out', async () => {
  const record = { key: 'k-shared-deadline', serverName: 'shareddeadline', enabled: true, injectionMode: 'session' };
  const defs = new Map();
  let provisionCount = 0;
  let disableCount = 0;
  const loaderEntered = Promise.withResolvers();
  const loaderRelease = Promise.withResolvers();
  const controller = createLazySpawnController({ tools: { definitions: () => [...defs.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      provisionCount += 1;
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      loaderEntered.resolve();
      await loaderRelease.promise;
      defs.set('mcp__shareddeadline__a', { name: 'mcp__shareddeadline__a' });
      defs.set('mcp__shareddeadline__b', { name: 'mcp__shareddeadline__b' });
    }),
    disable: async () => {
      disableCount += 1;
      defs.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    disableCount = 0;
    const gen = controller.configEpoch(record.key);

    const wakeA = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__shareddeadline__a',
      timeoutMs: 80,
      generation: gen,
      check: () => ({ ok: true, record }),
    });
    await loaderEntered.promise;
    await delay(30);

    const wakeB = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__shareddeadline__b',
      timeoutMs: 200,
      generation: gen,
      check: () => ({ ok: true, record }),
    });

    const resA = await wakeA;
    assert.equal(resA.code, 'PROVISION_TIMEOUT');

    loaderRelease.resolve();
    const resB = await wakeB;
    assert.equal(resB.ok, true, `caller B within its own deadline must succeed, got ${resB.code ?? 'error'}`);
    assert.equal(resB.recheck().ok, true);
    assert.equal(provisionCount, 1);
    assert.equal(disableCount, 0);
    assert.equal(controller.isDormant(record), false);
  } finally {
    loaderRelease.resolve();
    controller.dispose();
  }
});

test('P1: still-valid caller B re-provisions with remaining budget when shared loader times out on caller A budget', async () => {
  const record = { key: 'k-shared-retry', serverName: 'sharedretry', enabled: true, injectionMode: 'session' };
  const defs = new Map();
  const startupTimeouts = [];
  let provisionCount = 0;
  let disableCount = 0;
  const firstEntered = Promise.withResolvers();
  const firstRelease = Promise.withResolvers();
  const controller = createLazySpawnController({ tools: { definitions: () => [...defs.values()] } }, {
    pollIntervalMs: 5,
    getRecord: (key) => (key === record.key ? record : null),
    provision: (rec, opts) => controller.runConnectionTransition(rec.key, async () => {
      provisionCount += 1;
      startupTimeouts.push(opts.startupRequestTimeoutMs);
      controller.noteProvision(rec.key);
      opts.capturePrevious?.(controller.provisionEpoch(rec.key));
      if (provisionCount === 1) {
        firstEntered.resolve();
        await firstRelease.promise;
        throw Object.assign(new Error('first loader timed out under caller A budget'), { code: 'ETIMEDOUT' });
      }
      defs.set('mcp__sharedretry__b', { name: 'mcp__sharedretry__b' });
    }),
    disable: async () => {
      disableCount += 1;
      defs.clear();
    },
  });
  try {
    await controller.ensureDormantAtStartup(record);
    disableCount = 0;
    const gen = controller.configEpoch(record.key);

    const wakeA = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__sharedretry__a',
      timeoutMs: 60,
      generation: gen,
      check: () => ({ ok: true, record }),
    });
    await firstEntered.promise;
    await delay(20);

    const wakeB = controller.ensureProvisioned(record, {
      targetPublicName: 'mcp__sharedretry__b',
      timeoutMs: 260,
      generation: gen,
      check: () => ({ ok: true, record }),
    });

    const resA = await wakeA;
    assert.equal(resA.code, 'PROVISION_TIMEOUT');

    firstRelease.resolve();
    const resB = await wakeB;
    assert.equal(resB.ok, true, `caller B must re-provision and succeed, got ${resB.code ?? 'error'}`);
    assert.equal(resB.recheck().ok, true);
    assert.equal(provisionCount, 2);
    assert.equal(startupTimeouts.length, 2);
    assert.ok(startupTimeouts[1] >= 100);
    assert.equal(disableCount, 0);
    assert.equal(controller.isDormant(record), false);
  } finally {
    firstRelease.resolve();
    controller.dispose();
  }
});
