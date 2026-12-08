import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createLazySpawnController } from '../lib/lazy-spawn.js';
import { createToolCatalogRecord, toolCatalogCacheView } from '../lib/tool-catalog-cache.js';
import { createColdTargetGate } from '../lib/cold-warm.js';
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
