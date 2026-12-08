import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ASAR_DEPS_ROOT, ensureAsarDeps } from '../scripts/extract-asar-deps.mjs';

const nodeModule = await import('node:module');
const registerHooks = typeof nodeModule.registerHooks === 'function' ? nodeModule.registerHooks : null;
const asarStatus = registerHooks
  ? ensureAsarDeps()
  : { ok: false, reason: 'node:module registerHooks unavailable (requires Node >= 22.15)' };
const asarDepsAnchor = pathToFileURL(join(DEFAULT_ASAR_DEPS_ROOT, 'package.json')).href;

if (registerHooks && asarStatus.ok) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.startsWith('@deepseek-ai/')
        || specifier.startsWith('@standard-schema/')
        || (specifier === 'zod' && context.parentURL?.includes('.asar-deps'))
      ) {
        return nextResolve(specifier, { ...context, parentURL: asarDepsAnchor });
      }
      return nextResolve(specifier, context);
    },
  });
}

function makeFakeStorageDomain() {
  const stores = new Map();
  return {
    async open(def) {
      assert.ok(def && def.tables, 'defineConnectorDomain() should produce table definitions');
      const tables = new Map();
      for (const tableName of Object.keys(def.tables)) {
        if (!stores.has(tableName)) stores.set(tableName, new Map());
        const map = stores.get(tableName);
        tables.set(tableName, {
          async get(key) { return map.get(key); },
          async put(key, value) { map.set(key, value); },
          async delete(key) { return map.delete(key); },
          entries() { return map.entries(); },
          keys() { return map.keys(); },
          values() { return map.values(); },
          async clear() { map.clear(); },
        });
      }
      return {
        tables,
        on: () => () => {},
        async close() {},
      };
    },
  };
}

test('smoke: real app.asar dependencies import lib/index.js, validate Config, and boot under real Cordis Context', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  assert.equal(plugin.name, 'mcp-connector');
  assert.ok(Array.isArray(plugin.inject));
  for (const dep of ['tools', 'storageDomain', 'loader', 'workspaceRegistry']) {
    assert.ok(plugin.inject.includes(dep), `inject should include ${dep}`);
  }
  assert.equal(typeof plugin.Config, 'function', 'Config should be a real Schemastery schema');
  assert.equal(typeof plugin.apply, 'function');

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  const ctx = new Context();
  try {
    const rawConfig = {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    };
    const parsedConfig = plugin.Config({
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
    });
    assert.equal(parsedConfig.catalogUrl, '');
    assert.equal(parsedConfig.persistSecrets, false);
    assert.equal(parsedConfig.deferAlwaysUntilWorkspace, true);
    // T5 空闲回收：新字段必须在真实 schemastery 下有默认值（<= 0 关闭回收）。
    assert.equal(parsedConfig.idleReleaseTtlMs, 600_000);
    assert.equal(plugin.Config({ idleReleaseTtlMs: 0 }).idleReleaseTtlMs, 0);

    const registeredTools = [];
    ctx.provide('tools', {
      definitions: () => [],
      register: (def) => {
        if (def?.name) registeredTools.push(def.name);
        return () => {};
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', makeFakeStorageDomain());
    ctx.provide('loader', {
      entries: () => [],
      create: async () => {},
      update: async () => {},
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [],
      get: () => null,
      findByPath: () => null,
    });

    const errors = [];
    ctx.on('internal/error', (err) => errors.push(err));
    const fork = ctx.plugin(plugin, rawConfig);
    await fork;
    assert.ok(fork, 'plugin fork should be created');
    assert.deepEqual(errors, [], `unexpected Cordis internal errors: ${errors.map((e) => e?.stack || e?.message || e).join('; ')}`);
    assert.ok(registeredTools.includes('mcp_connector_status'), `expected mcp_connector_status to be registered, got: ${registeredTools.join(', ')}`);
    assert.ok(registeredTools.length >= 20, `expected >= 20 tools registered, got ${registeredTools.length}`);
    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: turn/start only wakes idle-dormant always connections bound to the triggering workspace', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-turn-scope-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  const ctx = new Context();
  try {
    const storage = makeFakeStorageDomain();
    const seededDomain = await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    await seededDomain.tables.get('connections').put('conn-a', {
      key: 'conn-a',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvA',
      serverName: 'srvA',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-b', {
      key: 'conn-b',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvB',
      serverName: 'srvB',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-global', {
      key: 'conn-global',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvGlobal',
      serverName: 'srvGlobal',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-a', global: false, projects: ['ws-a'] },
        { connectionKey: 'conn-b', global: false, projects: ['ws-b'] },
        { connectionKey: 'conn-global', global: true, projects: [] },
      ],
    });

    const activeTools = new Set();
    const loaderEvents = [];
    const loaderEntries = new Map();
    const sessionA = { id: 'sess-a', header: { cwd: join(tmpDir, 'proj-a') } };
    const sessionB = { id: 'sess-b', header: { cwd: join(tmpDir, 'proj-b') } };
    const agents = [
      { id: 'agent-a', session: sessionA },
      { id: 'agent-b', session: sessionB },
    ];
    let pauseSrvAUpdate = false;
    let releaseSrvAUpdate = null;
    let failSrvAUpdateOnce = false;
    let pauseSrvADisable = false;
    let releaseSrvADisable = null;

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        if (entry.config?.serverName === 'srvB') {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, disabled: entry.disabled });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (cfg.serverName === 'srvA' && disabled === false && pauseSrvAUpdate) {
          await new Promise((resolve) => { releaseSrvAUpdate = resolve; });
          if (failSrvAUpdateOnce) {
            failSrvAUpdateOnce = false;
            throw new Error('simulated srvA pass-1 wake failure');
          }
        }
        if (cfg.serverName === 'srvA' && disabled === true && pauseSrvADisable) {
          await new Promise((resolve) => { releaseSrvADisable = resolve; });
        }
        if (cfg.serverName === 'srvA' && disabled === false) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', id, disabled });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-a', path: join(tmpDir, 'proj-a'), sessionIds: ['agent-a', 'sess-a'] },
        { id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: ['agent-b', 'sess-b'] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const errors = [];
    ctx.on('internal/error', (err) => errors.push(err?.stack || err?.message || String(err)));
    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      idleReleaseTtlMs: 80,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    // Both workspaces have live tabs at startup, so both start provisioned (along with global).
    assert.ok(
      activeTools.has('mcp__srvA__ping'),
      `expected srvA at startup; activeTools=${[...activeTools].join(',')}; loaderEvents=${JSON.stringify(loaderEvents)}; errors=${JSON.stringify(errors)}`,
    );
    assert.ok(activeTools.has('mcp__srvB__ping'));
    assert.ok(activeTools.has('mcp__srvGlobal__ping'));

    // After idleReleaseTtlMs passes, all go idle-dormant.
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(activeTools.has('mcp__srvA__ping'), false);
    assert.equal(activeTools.has('mcp__srvB__ping'), false);
    assert.equal(activeTools.has('mcp__srvGlobal__ping'), false);

    // 1. Opening a new agent in ws-b (awaited serial agent/created) wakes srvB + global within budget
    // BEFORE tools.resolve() on step 1, while keeping idle-dormant srvA asleep.
    loaderEvents.length = 0;
    const agentB2 = { id: 'agent-b2', session: { id: 'sess-b2', header: { cwd: join(tmpDir, 'proj-b') } } };
    agents.push(agentB2);
    await ctx.serial('agent/created', { agent: agentB2, source: 'new' });
    assert.equal(activeTools.has('mcp__srvB__ping'), true, `serial agent/created in ws-b should wake srvB before returning; loaderEvents=${JSON.stringify(loaderEvents)}`);
    assert.equal(activeTools.has('mcp__srvGlobal__ping'), true, 'global always should wake on agent/created');
    assert.equal(activeTools.has('mcp__srvA__ping'), false, 'idle-dormant srvA in tab A must stay dormant when tab B opens');

    // Let srvB + srvGlobal expire again, then verify turn/start from unknown workspace wakes global only.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(activeTools.has('mcp__srvB__ping'), false);
    assert.equal(activeTools.has('mcp__srvGlobal__ping'), false);

    const unknownSession = { id: 'sess-unknown', header: { cwd: join(tmpDir, 'unregistered-dir') } };
    ctx.emit('session/event', unknownSession, { type: 'turn/start', data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeTools.has('mcp__srvGlobal__ping'), true, 'unknown workspace turn/start should still wake global:true always');
    assert.equal(activeTools.has('mcp__srvA__ping'), false, 'project-scoped srvA must remain dormant on unknown workspace turn');
    assert.equal(activeTools.has('mcp__srvB__ping'), false, 'project-scoped srvB must remain dormant on unknown workspace turn');

    // 2. Emit turn/start on sessionB: wakes srvB without waking srvA.
    await new Promise((resolve) => setTimeout(resolve, 120));
    loaderEvents.length = 0;
    ctx.emit('session/event', sessionB, { type: 'turn/start', data: { turn: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(activeTools.has('mcp__srvB__ping'), true, `srvB in active turn workspace should wake; loaderEvents=${JSON.stringify(loaderEvents)}`);
    assert.equal(activeTools.has('mcp__srvA__ping'), false, 'srvA in idle background tab must stay dormant');

    // 3. Emit turn/start on sessionA (waking srvA with 25ms loader.update), then immediately run serial agent/created on ws-b:
    // agent/created must wait for its queued ws-b pass rather than returning early while sessionA's reconcile runs.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(activeTools.has('mcp__srvB__ping'), false);
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 2 } });
    const agentB3 = { id: 'agent-b3', session: { id: 'sess-b3', header: { cwd: join(tmpDir, 'proj-b') } } };
    agents.push(agentB3);
    await ctx.serial('agent/created', { agent: agentB3, source: 'new' });
    assert.equal(activeTools.has('mcp__srvB__ping'), true, 'agent/created queued behind running reconcile must still await its own workspace pass');

    // 4. Same-workspace queued agent/created: pass 1 for ws-a pauses & fails once (srvA stays dormant);
    // agent/created for ws-a arrives mid-pass-1 and must NOT resolve at pass-1 end—only after queued pass-2 wakes srvA.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(activeTools.has('mcp__srvA__ping'), false);
    pauseSrvAUpdate = true;
    failSrvAUpdateOnce = true;
    releaseSrvAUpdate = null;
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(typeof releaseSrvAUpdate, 'function', 'pass-1 srvA wake should be paused');

    const agentA2 = { id: 'agent-a2', session: { id: 'sess-a2', header: { cwd: join(tmpDir, 'proj-a') } } };
    agents.push(agentA2);
    let serialSettled = false;
    const serialSameWs = ctx.serial('agent/created', { agent: agentA2, source: 'new' }).then(() => {
      serialSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(serialSettled, false);

    pauseSrvAUpdate = false;
    releaseSrvAUpdate();
    await serialSameWs;
    assert.equal(activeTools.has('mcp__srvA__ping'), true, 'same-workspace queued agent/created must wait for pass 2 after pass 1 finishes');

    // 5a. Unrelated workspace (sessionB) turn/start colliding with srvA's in-flight idle-ttl disable
    // must NOT wake srvA after disable finishes.
    pauseSrvADisable = true;
    releaseSrvADisable = null;
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(typeof releaseSrvADisable, 'function', 'srvA idle-ttl disable must be paused in flight');
    loaderEvents.length = 0;
    ctx.emit('session/event', sessionB, { type: 'turn/start', data: { turn: 4 } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    pauseSrvADisable = false;
    releaseSrvADisable();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(activeTools.has('mcp__srvA__ping'), false, 'unrelated sessionB turn/start must leave srvA dormant after disable completes');
    assert.deepEqual(
      loaderEvents.filter((e) => e.id.includes('conn-a')).map((e) => e.disabled),
      [true],
      'unrelated sessionB turn/start must not queue enable(false) for srvA',
    );

    // 5b. Same-workspace (sessionA) turn/start colliding with srvA's in-flight idle-ttl disable
    // must be retained and automatically re-provision srvA after disable completes (no second wake event).
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 5 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(activeTools.has('mcp__srvA__ping'), true);
    pauseSrvADisable = true;
    releaseSrvADisable = null;
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(typeof releaseSrvADisable, 'function', 'srvA idle-ttl disable must be paused in flight for 5b');
    loaderEvents.length = 0;
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 6 } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    pauseSrvADisable = false;
    releaseSrvADisable();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(activeTools.has('mcp__srvA__ping'), true, 'srvA must re-provision for sessionA turn/start that arrived mid-disable');
    const srvAEvents = loaderEvents.filter((e) => e.id.includes('conn-a'));
    assert.deepEqual(
      srvAEvents.map((e) => e.disabled),
      [true, false],
      `srvA must finish disable(true) then re-enable(false) from the in-flight wake; events=${JSON.stringify(srvAEvents)}`,
    );

    // 5c. Serial agent/created in ws-a colliding with srvA's in-flight idle-ttl disable
    // must wait for disable(true) -> enable(false) before resolving.
    pauseSrvADisable = true;
    releaseSrvADisable = null;
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(typeof releaseSrvADisable, 'function', 'srvA idle-ttl disable must be paused in flight for 5c');
    loaderEvents.length = 0;
    const agentA3 = { id: 'agent-a3', session: { id: 'sess-a3', header: { cwd: join(tmpDir, 'proj-a') } } };
    agents.push(agentA3);
    let agentA3Settled = false;
    const agentA3Promise = ctx.serial('agent/created', { agent: agentA3, source: 'new' }).then(() => {
      agentA3Settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(agentA3Settled, false, 'serial agent/created must wait while srvA disable + re-provision is pending');
    pauseSrvADisable = false;
    releaseSrvADisable();
    await agentA3Promise;
    assert.equal(activeTools.has('mcp__srvA__ping'), true, 'srvA must be provisioned when serial agent/created resolves');
    assert.deepEqual(
      loaderEvents.filter((e) => e.id.includes('conn-a')).map((e) => e.disabled),
      [true, false],
    );

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: production session disposal during provisioning and always reconfigure vs idle TTL', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-prod-races-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  const ctx = new Context();
  try {
    const storage = makeFakeStorageDomain();
    const seededDomain = await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    await seededDomain.tables.get('connections').put('conn-sess', {
      key: 'conn-sess',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvsess',
      serverName: 'srvsess',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'session',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-always', {
      key: 'conn-always',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvalways',
      serverName: 'srvalways',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-sess', global: true, projects: [] },
        { connectionKey: 'conn-always', global: true, projects: [] },
      ],
    });
    await seededDomain.tables.get('tool_catalog').put('conn-sess', {
      connectionKey: 'conn-sess',
      connectorId: '__json__',
      serverName: 'srvsess',
      tools: [{ name: 'ping', publicName: 'mcp__srvsess__ping', description: 'ping' }],
      updatedAt: 1000,
    });

    const activeTools = new Set();
    const loaderEvents = [];
    const loaderEntries = new Map();
    const registeredTools = new Map();
    const registeredCommands = new Map();
    const session1 = { id: 'sess-1', header: { cwd: join(tmpDir, 'proj-1') } };
    const agent1 = { id: 'agent-1', session: session1 };
    const agents = [agent1];

    let pauseSessEnable = false;
    let releaseSessEnable = null;
    let failSessReconf = false;
    let alwaysUpdateDelayMs = 0;

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: (def) => {
        if (def?.name) registeredTools.set(def.name, def);
        return () => registeredTools.delete(def?.name);
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('commands', {
      register: (cmd) => {
        if (cmd?.name) registeredCommands.set(cmd.name, cmd);
        return () => registeredCommands.delete(cmd?.name);
      },
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        if (entry.config?.serverName === 'srvsess' && entry.disabled === false && pauseSessEnable) {
          await new Promise((resolve) => { releaseSessEnable = resolve; });
        }
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', server: entry.config?.serverName, disabled: entry.disabled });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (cfg.serverName === 'srvsess' && disabled === false && pauseSessEnable) {
          await new Promise((resolve) => { releaseSessEnable = resolve; });
          if (failSessReconf) {
            throw new Error('simulated reconfigure failure');
          }
        }
        if (cfg.serverName === 'srvalways' && disabled === false && alwaysUpdateDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, alwaysUpdateDelayMs));
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', server: cfg.serverName, disabled });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-1', path: join(tmpDir, 'proj-1'), sessionIds: ['agent-1', 'sess-1'] }],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      idleReleaseTtlMs: 70,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    // 1. Always reconfigure vs old idle TTL: wait 45ms of 70ms TTL, then run a 60ms reconfigure.
    assert.equal(activeTools.has('mcp__srvalways__ping'), true);
    await new Promise((resolve) => setTimeout(resolve, 45));
    loaderEvents.length = 0;
    alwaysUpdateDelayMs = 60;
    const reconfigureTool = registeredTools.get('mcp_connector_reconfigure');
    assert.ok(reconfigureTool, 'mcp_connector_reconfigure must be registered');
    const reconfRes = await reconfigureTool.execute({
      key: 'conn-always',
      json: JSON.stringify({
        mcpServers: {
          srvalways: {
            command: 'node',
            args: ['-e', 'console.log(1)'],
          },
        },
      }),
    });
    assert.equal(reconfRes.ok, true, `reconfigure should succeed: ${reconfRes.message}`);
    const alwaysDisablesDuringReconf = loaderEvents.filter((e) => e.server === 'srvalways' && e.disabled === true);
    assert.deepEqual(alwaysDisablesDuringReconf, [], 'old idle TTL must not disable always during reconfigure');
    assert.equal(activeTools.has('mcp__srvalways__ping'), true, 'reconfigured always must stay active immediately after reconfigure');

    // Fresh idle TTL after reconfigure must eventually release srvalways.
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__srvalways__ping'), false, 'fresh TTL after reconfigure should make srvalways idle-dormant');

    // 2. Production session disposal scan while dormant+provisioning:
    // /mcp srvsess starts provisioning (dormant flag still set until tools arrive), agent1 disposes mid-flight.
    const mcpCmd = registeredCommands.get('mcp');
    assert.ok(mcpCmd, '/mcp command must be registered');
    loaderEvents.length = 0;
    pauseSessEnable = true;
    const mcpPromise = mcpCmd.handler({ rawInput: 'srvsess', agent: agent1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(typeof releaseSessEnable, 'function', 'srvsess loader.update should be in flight');

    // Last agent exits while srvsess is still provisioning (and still marked dormant).
    agents.length = 0;
    ctx.emit('agent/disposed', { agent: agent1 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Finish provisioning: post-provision release must immediately disable srvsess.
    pauseSessEnable = false;
    releaseSessEnable();
    await mcpPromise;
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(activeTools.has('mcp__srvsess__ping'), false, 'session connection whose last agent disposed mid-provision must be released');
    const sessDisables = loaderEvents.filter((e) => e.server === 'srvsess' && e.disabled === true);
    assert.ok(sessDisables.length >= 1, `expected post-provision disable for srvsess; loaderEvents=${JSON.stringify(loaderEvents)}`);

    // 3. Failed reconfigure rollback when last session exited mid-provision:
    const session2 = { id: 'sess-2', header: { cwd: join(tmpDir, 'proj-1') } };
    const agent2 = { id: 'agent-2', session: session2 };
    agents.push(agent2);
    releaseSessEnable = null;
    await mcpCmd.handler({ rawInput: 'srvsess', agent: agent2 });
    assert.equal(activeTools.has('mcp__srvsess__ping'), true);

    loaderEvents.length = 0;
    pauseSessEnable = true;
    failSessReconf = true;
    const reconfSessPromise = reconfigureTool.execute({
      key: 'conn-sess',
      json: JSON.stringify({
        mcpServers: {
          srvsess: {
            command: 'node',
            args: ['-e', 'console.log(2)'],
          },
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(typeof releaseSessEnable, 'function', 'srvsess reconfigure loader.update should be in flight');

    agents.length = 0;
    ctx.emit('agent/disposed', { agent: agent2 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    pauseSessEnable = false;
    releaseSessEnable();
    const reconfSessRes = await reconfSessPromise;
    failSessReconf = false;
    assert.equal(reconfSessRes.ok, false, 'failed reconfigure should return ok:false');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activeTools.has('mcp__srvsess__ping'), false, 'failed reconfigure rollback must release session when last agent disposed mid-flight');

    await fork.dispose();
    await ctx.fiber.dispose();

    // 4. Negative requestTimeoutMs on agent/created uses bounded wait (does not skip timeout or hang)
    const ctxNeg = new Context();
    const storageNeg = makeFakeStorageDomain();
    const domainNeg = await storageNeg.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    await domainNeg.tables.get('connections').put('conn-neg', {
      key: 'conn-neg',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvneg',
      serverName: 'srvneg',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await domainNeg.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [{ connectionKey: 'conn-neg', global: false, projects: ['ws-neg'] }],
    });
    const negTools = new Set();
    const negEntries = new Map();
    const negAgents = [];
    ctxNeg.provide('tools', {
      definitions: () => [...negTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctxNeg.provide('storageDomain', storageNeg);
    ctxNeg.provide('loader', {
      entries: () => [...negEntries.values()],
      resolve: (id) => {
        const found = negEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        if (!entry.disabled) await new Promise((resolve) => setTimeout(resolve, 20));
        negEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) negTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = negEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (disabled === false) await new Promise((resolve) => setTimeout(resolve, 20));
        negEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        if (disabled) negTools.delete(`mcp__${cfg.serverName}__ping`);
        else negTools.add(`mcp__${cfg.serverName}__ping`);
      },
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctxNeg.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-neg', path: join(tmpDir, 'proj-neg'), sessionIds: [] }],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctxNeg.provide('agents', {
      list: () => negAgents,
      get: (id) => negAgents.find((a) => a.id === id),
    });
    const forkNeg = ctxNeg.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      requestTimeoutMs: -500,
      idleReleaseTtlMs: 80,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await forkNeg;
    assert.equal(negTools.has('mcp__srvneg__ping'), false);
    const negAgent = { id: 'agent-neg', session: { id: 'sess-neg', header: { cwd: join(tmpDir, 'proj-neg') } } };
    negAgents.push(negAgent);
    await ctxNeg.serial('agent/created', { agent: negAgent, source: 'new' });
    assert.equal(negTools.has('mcp__srvneg__ping'), true, 'negative requestTimeoutMs must still use bounded wait on agent/created');
    await forkNeg.dispose();
    await ctxNeg.fiber.dispose();

    // 5. Bounded timeout actually cuts off a hanging loader.create at budgetMs (requestTimeoutMs: 40)
    // AND unblocks subsequent workspaces queued in reconcilePendingWorkspaces.
    const ctxBound = new Context();
    const storageBound = makeFakeStorageDomain();
    const domainBound = await storageBound.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    await domainBound.tables.get('connections').put('conn-hang', {
      key: 'conn-hang',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvhang',
      serverName: 'srvhang',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await domainBound.tables.get('connections').put('conn-ok', {
      key: 'conn-ok',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvok',
      serverName: 'srvok',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await domainBound.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-hang', global: false, projects: ['ws-hang'] },
        { connectionKey: 'conn-ok', global: false, projects: ['ws-ok'] },
      ],
    });
    const hangEntries = new Map();
    const okTools = new Set();
    const hangAgents = [];
    let hangCreateEntered = false;
    ctxBound.provide('tools', {
      definitions: () => [...okTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctxBound.provide('storageDomain', storageBound);
    ctxBound.provide('loader', {
      entries: () => [...hangEntries.values()],
      resolve: (id) => {
        const found = hangEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: (entry) => {
        if (entry.config?.serverName === 'srvhang' && !entry.disabled) {
          hangCreateEntered = true;
          return new Promise(() => {});
        }
        hangEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) okTools.add(`mcp__${entry.config.serverName}__ping`);
        return Promise.resolve();
      },
      update: async () => {},
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctxBound.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-hang', path: join(tmpDir, 'proj-hang'), sessionIds: [] },
        { id: 'ws-ok', path: join(tmpDir, 'proj-ok'), sessionIds: [] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctxBound.provide('agents', {
      list: () => hangAgents,
      get: (id) => hangAgents.find((a) => a.id === id),
    });
    const forkBound = ctxBound.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      requestTimeoutMs: 40,
      idleReleaseTtlMs: 80,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await forkBound;
    const hangAgent = { id: 'agent-hang', session: { id: 'sess-hang', header: { cwd: join(tmpDir, 'proj-hang') } } };
    const okAgent = { id: 'agent-ok', session: { id: 'sess-ok', header: { cwd: join(tmpDir, 'proj-ok') } } };
    hangAgents.push(hangAgent, okAgent);
    const t0 = Date.now();
    const hangSerial = ctxBound.serial('agent/created', { agent: hangAgent, source: 'new' });
    // Queue ws-ok right behind ws-hang while ws-hang is stuck in loader.create
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(hangCreateEntered, true, 'srvhang loader.create must have been entered');
    const okSerial = ctxBound.serial('agent/created', { agent: okAgent, source: 'new' });
    await Promise.all([hangSerial, okSerial]);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 350, `queued ws-ok must not hang behind ws-hang (elapsed=${elapsedMs}ms)`);
    assert.equal(okTools.has('mcp__srvok__ping'), true, 'subsequent workspace ws-ok must dequeue and provision after ws-hang pass budget');
    await forkBound.dispose();
    await ctxBound.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: batch persist failure rollback preserves idleDormant, snapshot deleted entry, and active always TTL', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-batch-rb-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  const ctx = new Context();
  try {
    const baseStorage = makeFakeStorageDomain();
    let failPutServer = null;
    let connStorageTable = null;
    let snapStorageTable = null;
    let seenImportSnapshotKey = null;
    let pauseBatchTwoDisable = false;
    let releaseBatchTwoDisable = null;
    const storage = {
      async open(schema) {
        const opened = await baseStorage.open(schema);
        const connTable = opened.tables.get('connections');
        connStorageTable = connTable;
        snapStorageTable = opened.tables.get('snapshots');
        const origPut = connTable.put.bind(connTable);
        connTable.put = async (key, value) => {
          if (failPutServer && value?.serverName === failPutServer) {
            const importSnapEntry = snapStorageTable
              ? [...snapStorageTable.entries()].findLast(([, snap]) => snap?.reason === 'import')
              : null;
            seenImportSnapshotKey = importSnapEntry ? importSnapEntry[0] : null;
            const target = failPutServer;
            failPutServer = null;
            throw new Error(`simulated storage write failure on ${target}`);
          }
          return origPut(key, value);
        };
        return opened;
      },
    };

    const seededDomain = await baseStorage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    // batchone: global always -> expires via idleReleaseTtlMs so it becomes idleDormant before batch import
    await seededDomain.tables.get('connections').put('json-batchone', {
      key: 'json-batchone',
      connectorId: '__json__',
      kind: 'json',
      name: 'batchone',
      serverName: 'batchone',
      transport: 'stdio',
      command: 'node',
      args: ['-e', 'orig'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    // batchtwo: project-scoped to ws-live -> woken by turn/start right before batch import so it stays active
    await seededDomain.tables.get('connections').put('json-batchtwo', {
      key: 'json-batchtwo',
      connectorId: '__json__',
      kind: 'json',
      name: 'batchtwo',
      serverName: 'batchtwo',
      transport: 'stdio',
      command: 'node',
      args: ['-e', 'orig2'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    // Seed a snapshot that removes json-batchthree (present as absentKeys) and restores batchone/batchtwo
    await seededDomain.tables.get('snapshots').put('snap-remove-three', {
      key: 'snap-remove-three',
      createdAt: 2000,
      updatedAt: 2000,
      reason: 'manual:test-remove-three',
      targetKeys: ['json-batchone', 'json-batchtwo', 'json-batchthree'],
      absentKeys: ['json-batchthree'],
      records: [
        {
          key: 'json-batchone',
          connectorId: '__json__',
          kind: 'json',
          name: 'batchone',
          serverName: 'batchone',
          transport: 'stdio',
          command: 'node',
          args: ['-e', 'orig'],
          env: {},
          cwd: '',
          headers: {},
          enabled: true,
          injectionMode: 'always',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          key: 'json-batchtwo',
          connectorId: '__json__',
          kind: 'json',
          name: 'batchtwo',
          serverName: 'batchtwo',
          transport: 'stdio',
          command: 'node',
          args: ['-e', 'orig2'],
          env: {},
          cwd: '',
          headers: {},
          enabled: true,
          injectionMode: 'always',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'json-batchone', global: false, projects: ['ws-one'] },
        { connectionKey: 'json-batchtwo', global: false, projects: ['ws-live'] },
      ],
    });

    const activeTools = new Set();
    const loaderEntries = new Map();
    const registeredTools = new Map();
    const sessionOne = { id: 'sess-one', header: { cwd: join(tmpDir, 'proj-one') } };
    const agentOne = { id: 'agent-one', session: sessionOne };
    const sessionLive = { id: 'sess-live', header: { cwd: join(tmpDir, 'proj-live') } };
    const agentLive = { id: 'agent-live', session: sessionLive };
    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: (def) => {
        if (def?.name) registeredTools.set(def.name, def);
        return () => registeredTools.delete(def?.name);
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (cfg.serverName === 'batchtwo' && disabled === true && pauseBatchTwoDisable) {
          await new Promise((resolve) => { releaseBatchTwoDisable = resolve; });
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        if (cur?.options?.config?.serverName) activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
        loaderEntries.delete(id);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-one', path: join(tmpDir, 'proj-one'), sessionIds: ['agent-one', 'sess-one'] },
        { id: 'ws-live', path: join(tmpDir, 'proj-live'), sessionIds: ['agent-live', 'sess-live'] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    const allAgents = [agentOne, agentLive];
    ctx.provide('agents', { list: () => allAgents, get: (id) => allAgents.find((a) => a.id === id) });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      idleReleaseTtlMs: 70,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    // Wait for both to become idle-dormant, then wake ONLY batchtwo so batchone is idleDormant while batchtwo is active.
    assert.equal(activeTools.has('mcp__batchone__ping'), true);
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__batchone__ping'), false, 'batchone should be idle-dormant');
    assert.equal(activeTools.has('mcp__batchtwo__ping'), false, 'batchtwo should be idle-dormant');

    ctx.emit('session/event', sessionLive, { type: 'turn/start', data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true, 'batchtwo must be active before batch import');
    assert.equal(activeTools.has('mcp__batchone__ping'), false, 'batchone must stay idle-dormant');

    // Import batch updating batchone (idle-dormant), batchtwo (active), AND adding batchthree where one-shot put fails on batchthree.
    const importTool = registeredTools.get('mcp_connector_import_json');
    assert.ok(importTool, 'mcp_connector_import_json must be registered');

    const snapshotTool = registeredTools.get('mcp_connector_snapshot');
    assert.ok(snapshotTool, 'mcp_connector_snapshot must be registered');
    const assertRestoredRecordMatches = (actual, expected) => {
      assert.ok(actual && typeof actual === 'object', 'restored record must exist in storage');
      const { updatedAt: actualUpdatedAt, ...actualRest } = actual;
      const { updatedAt: expectedUpdatedAt, ...expectedRest } = expected;
      assert.deepEqual(JSON.parse(JSON.stringify(actualRest)), JSON.parse(JSON.stringify(expectedRest)));
      assert.ok(typeof actualUpdatedAt === 'number' && actualUpdatedAt >= expectedUpdatedAt);
    };
    const origBatchOne = structuredClone(await connStorageTable.get('json-batchone'));
    const origBatchTwo = structuredClone(await connStorageTable.get('json-batchtwo'));

    failPutServer = 'batchthree';
    seenImportSnapshotKey = null;
    const importRes = await importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          batchone: { command: 'node', args: ['-e', 'new1'] },
          batchtwo: { command: 'node', args: ['-e', 'new2'] },
          batchthree: { command: 'node', args: ['-e', 'new3'] },
        },
      }),
    });
    failPutServer = null;
    const batchImportSnapKey = seenImportSnapshotKey;
    seenImportSnapshotKey = null;
    assert.equal(importRes.ok, false, 'batch import failing on batchthree storage write must roll back');
    assert.ok(batchImportSnapKey, 'batch import must create an import recovery snapshot before failing');
    assert.equal(
      await snapStorageTable.get(batchImportSnapKey),
      undefined,
      'clean batch import rollback must delete its created recovery snapshot from storage',
    );
    const snapsAfterBatchImport = await snapshotTool.execute({ action: 'list' });
    assert.deepEqual(
      snapsAfterBatchImport.detail.items.filter((item) => item.id === batchImportSnapKey || item.reason === 'import'),
      [],
      'clean batch import rollback must discard recovery snapshot (rollbackErrors.length === 0)',
    );
    assertRestoredRecordMatches(await connStorageTable.get('json-batchone'), origBatchOne);
    assertRestoredRecordMatches(await connStorageTable.get('json-batchtwo'), origBatchTwo);
    assert.equal(await connStorageTable.get('json-batchthree'), undefined);

    // Verify batchone kept its original config, stayed disabled, AND preserved idleDormant
    // (agent/created({}) checks includeIdleDormant: false against eligibleAtStartup, which is true for ws-one!).
    const batchOneEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'batchone');
    assert.ok(batchOneEntry, 'batchone loader entry must exist after rollback');
    assert.equal(batchOneEntry.options.disabled, true, 'idle-dormant original must remain disabled after rollback');
    assert.deepEqual(batchOneEntry.options.config.args, ['-e', 'orig'], 'idle-dormant original config must be restored');
    await ctx.serial('agent/created', {});
    assert.equal(activeTools.has('mcp__batchone__ping'), false, 'rollback must preserve idleDormant so includeIdleDormant:false does not wake batchone');

    // Verify originally-active batchtwo rolled back storage + Host config AND resumes its idle TTL directly WITHOUT turn/start!
    const batchTwoEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'batchtwo');
    assert.deepEqual(batchTwoEntry?.options?.config?.args, ['-e', 'orig2']);
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true, 'active batchtwo must remain active immediately after rollback');
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__batchtwo__ping'), false, 'active original batchtwo must expire via resumed idle TTL without extra wakeup');

    // Race test: batchtwo is active, its TTL disable enters loader.update (paused BEFORE dormantKeys.add),
    // import starts on batchtwo (initialDormant=false), waits for TTL disable (which sets dormantKeys.add),
    // then fails persistRecord on batchtwo BEFORE markActive -> rollback must clear dormantKeys and resume TTL!
    ctx.emit('session/event', sessionLive, { type: 'turn/start', data: { turn: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true);
    pauseBatchTwoDisable = true;
    releaseBatchTwoDisable = null;
    await new Promise((resolve) => setTimeout(resolve, 95));
    assert.equal(typeof releaseBatchTwoDisable, 'function', 'batchtwo TTL disable must be paused in flight');

    const beforeRaceBatchTwo = structuredClone(await connStorageTable.get('json-batchtwo'));
    failPutServer = 'batchtwo';
    seenImportSnapshotKey = null;
    const raceImportPromise = importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          batchtwo: { command: 'node', args: ['-e', 'race-new'] },
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    pauseBatchTwoDisable = false;
    releaseBatchTwoDisable();
    const raceImportRes = await raceImportPromise;
    failPutServer = null;
    const raceImportSnapKey = seenImportSnapshotKey;
    seenImportSnapshotKey = null;
    assert.equal(raceImportRes.ok, false);
    assert.ok(raceImportSnapKey, 'race import must create an import recovery snapshot before failing');
    assert.equal(
      await snapStorageTable.get(raceImportSnapKey),
      undefined,
      'clean race import rollback must delete its created recovery snapshot from storage',
    );
    const snapsAfterRaceImport = await snapshotTool.execute({ action: 'list' });
    assert.deepEqual(
      snapsAfterRaceImport.detail.items.filter((item) => item.id === raceImportSnapKey || item.reason === 'import'),
      [],
      'clean race import rollback must discard recovery snapshot (rollbackErrors.length === 0)',
    );
    assertRestoredRecordMatches(await connStorageTable.get('json-batchtwo'), beforeRaceBatchTwo);
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true, 'rolled-back active batchtwo must be online');
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__batchtwo__ping'), false, 'rolled-back active batchtwo must clear dormantKeys and resume TTL');

    // Now test snapshot restore failure rolling back a deleted dormant entry AND clean storage rollback:
    const okImport = await importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          batchthree: { command: 'node', args: ['-e', 'orig3'] },
        },
      }),
    });
    assert.equal(okImport.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__batchthree__ping'), false, 'batchthree should go idle-dormant before snapshot restore test');

    // Capture per-transaction baselines immediately before snapshot restore, then inject one-shot failure on batchtwo:
    const beforeSnapBatchOne = structuredClone(await connStorageTable.get('json-batchone'));
    const beforeSnapBatchTwo = structuredClone(await connStorageTable.get('json-batchtwo'));
    const beforeSnapBatchThree = structuredClone(await connStorageTable.get('json-batchthree'));
    failPutServer = 'batchtwo';
    const snapRestore = await snapshotTool.execute({ action: 'restore', snapshotId: 'snap-remove-three' });
    failPutServer = null;
    assert.equal(snapRestore.ok, false, 'snapshot restore failing on batchtwo put must fail and roll back');
    assertRestoredRecordMatches(await connStorageTable.get('json-batchone'), beforeSnapBatchOne);
    assertRestoredRecordMatches(await connStorageTable.get('json-batchtwo'), beforeSnapBatchTwo);
    assertRestoredRecordMatches(await connStorageTable.get('json-batchthree'), beforeSnapBatchThree);

    const batchThreeEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'batchthree');
    assert.ok(batchThreeEntry, 'removed dormant batchthree must be recreated on snapshot rollback');
    assert.equal(batchThreeEntry.options.disabled, true, 'recreated dormant batchthree must stay disabled');
    assert.deepEqual(batchThreeEntry.options.config.args, ['-e', 'orig3']);
    assert.equal(activeTools.has('mcp__batchthree__ping'), false);

    // Verify batchone & batchthree remain idleDormant across includeIdleDormant:false,
    // AND can subsequently wake cleanly on turn/start without "MCP provision generation changed" (P1-3).
    await ctx.serial('agent/created', {});
    assert.equal(activeTools.has('mcp__batchone__ping'), false);
    assert.equal(activeTools.has('mcp__batchthree__ping'), false);
    ctx.emit('session/event', sessionOne, { type: 'turn/start', data: { turn: 3 } });
    ctx.emit('session/event', sessionLive, { type: 'turn/start', data: { turn: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activeTools.has('mcp__batchone__ping'), true, 'rolled-back dormant batchone must wake without generation mismatch');
    assert.equal(activeTools.has('mcp__batchthree__ping'), true, 'rolled-back dormant batchthree must wake without generation mismatch');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: OAuth token refresh colliding with in-flight idle-ttl disable does not wake dormant connection', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-oauth-ttl-'));
  const prevDshHome = process.env.DSH_HOME;
  const origFetch = globalThis.fetch;
  process.env.DSH_HOME = tmpDir;

  try {
    const ctx = new Context();
    const storage = makeFakeStorageDomain();
    const seededDomain = await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const now = Date.now();
    const grantKey = 'grant:default:ttl-race';
    await seededDomain.tables.get('grants').put(grantKey, {
      key: grantKey,
      issuer: 'https://oauth.example.test',
      clientId: 'client-1',
      tokenEndpointAuthMethod: 'none',
      scope: 'mcp:tools',
      account: 'default',
      accessToken: 'tok-old',
      accessTokenExpiresAt: now + 1_230,
      refreshToken: 'ref-old',
      authorizedResources: ['https://mcp.example.test/mcp'],
      connectorIds: ['__json__'],
      updatedAt: now - 5_000,
    });
    await seededDomain.tables.get('connections').put('conn-oauth', {
      key: 'conn-oauth',
      connectorId: '__json__',
      kind: 'json',
      name: 'oauthsrv',
      serverName: 'oauthsrv',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/mcp',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-oauth', global: false, projects: ['ws-oauth'] },
      ],
    });

    const activeTools = new Set();
    const loaderEvents = [];
    const loaderEntries = new Map();
    const sessionOauth = { id: 'sess-oauth', header: { cwd: join(tmpDir, 'proj-oauth') } };
    const agents = [{ id: 'agent-oauth', session: sessionOauth }];
    let pauseDisable = false;
    let releaseDisable = null;
    let tokenRefreshCount = 0;

    globalThis.fetch = async (url) => {
      const textUrl = String(url);
      if (textUrl.includes('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          issuer: 'https://oauth.example.test',
          authorization_endpoint: 'https://oauth.example.test/authorize',
          token_endpoint: 'https://oauth.example.test/token',
          registration_endpoint: 'https://oauth.example.test/register',
          revocation_endpoint: 'https://oauth.example.test/revoke',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (textUrl === 'https://oauth.example.test/token') {
        tokenRefreshCount += 1;
        return new Response(JSON.stringify({
          access_token: 'tok-new',
          refresh_token: 'ref-new',
          expires_in: 3600,
          token_type: 'Bearer',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch url: ${textUrl}`);
    };

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, disabled: entry.disabled, auth: entry.config?.headers?.Authorization ?? null });
        if (!entry.disabled) activeTools.add('mcp__oauthsrv__ping');
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        if (disabled && pauseDisable) {
          await new Promise((resolve) => { releaseDisable = resolve; });
        }
        const nextConfig = patch.config ?? cur.options.config;
        loaderEntries.set(id, { id, options: { ...cur.options, config: nextConfig, disabled } });
        loaderEvents.push({ op: 'update', id, disabled, auth: nextConfig?.headers?.Authorization ?? null });
        if (disabled) activeTools.delete('mcp__oauthsrv__ping');
        else activeTools.add('mcp__oauthsrv__ping');
      },
      remove: async (id) => {
        loaderEntries.delete(id);
        activeTools.delete('mcp__oauthsrv__ping');
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-oauth', path: join(tmpDir, 'proj-oauth'), sessionIds: ['agent-oauth', 'sess-oauth'] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 80,
      refreshSkewMs: 1_000,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;
    assert.equal(activeTools.has('mcp__oauthsrv__ping'), true, 'oauthsrv must start active for ws-oauth');

    // Pause idle-ttl disable while in flight, before dormantKeys is marked.
    pauseDisable = true;
    releaseDisable = null;
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(typeof releaseDisable, 'function', 'idle-ttl disable must be paused in flight');
    loaderEvents.length = 0;

    // Wait for scheduled OAuth refresh to fetch new token and hit beginExternalProvision(record).
    const deadline = Date.now() + 1_500;
    while (tokenRefreshCount === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(tokenRefreshCount, 1, 'scheduled OAuth refresh must have executed while disable was paused');
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(loaderEvents, [], 'refresh must wait for in-flight disable before touching loader');

    // Release disable; OAuth refresh must re-check isDormant and NOT re-wake the connection.
    pauseDisable = false;
    releaseDisable();
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(activeTools.has('mcp__oauthsrv__ping'), false, 'OAuth refresh must not wake connection that finished TTL disable');
    assert.deepEqual(
      loaderEvents.map((e) => e.disabled),
      [true],
      `OAuth refresh colliding with TTL disable must only record disable(true), got ${JSON.stringify(loaderEvents)}`,
    );
    const updatedGrant = await seededDomain.tables.get('grants').get(grantKey);
    assert.equal(updatedGrant.accessToken, 'tok-new', 'refreshed token must still be persisted');

    // Subsequent workspace activity wakes it cleanly with the refreshed token.
    ctx.emit('session/event', sessionOauth, { type: 'turn/start', data: { turn: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(activeTools.has('mcp__oauthsrv__ping'), true);
    const lastEvent = loaderEvents.at(-1);
    assert.equal(lastEvent.disabled, false);
    assert.equal(lastEvent.auth, 'Bearer tok-new');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: OAuth refresh isolates hung sibling disable, reschedules next refresh, and directory change + /mcp handle hung/in-flight disables', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-resilience-'));
  const prevDshHome = process.env.DSH_HOME;
  const origFetch = globalThis.fetch;
  process.env.DSH_HOME = tmpDir;

  try {
    const ctx = new Context();
    const storage = makeFakeStorageDomain();
    const seededDomain = await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const now = Date.now();
    const grantKey = 'grant:default:shared-hung';
    await seededDomain.tables.get('grants').put(grantKey, {
      key: grantKey,
      issuer: 'https://oauth.example.test',
      clientId: 'client-1',
      tokenEndpointAuthMethod: 'none',
      scope: 'mcp:tools',
      account: 'default',
      accessToken: 'tok-v1',
      accessTokenExpiresAt: now + 1_260,
      refreshToken: 'ref-v1',
      authorizedResources: ['https://mcp.example.test/mcp'],
      connectorIds: ['__json__'],
      updatedAt: now - 5_000,
    });
    await seededDomain.tables.get('connections').put('conn-oauth-hung', {
      key: 'conn-oauth-hung',
      connectorId: '__json__',
      kind: 'json',
      name: 'oauthhung',
      serverName: 'oauthhung',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/hung',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-oauth-ok', {
      key: 'conn-oauth-ok',
      connectorId: '__json__',
      kind: 'json',
      name: 'oauthok',
      serverName: 'oauthok',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/ok',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-sess-hung', {
      key: 'conn-sess-hung',
      connectorId: '__json__',
      kind: 'json',
      name: 'sesshung',
      serverName: 'sesshung',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'session',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-sess-ok', {
      key: 'conn-sess-ok',
      connectorId: '__json__',
      kind: 'json',
      name: 'sessok',
      serverName: 'sessok',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'session',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-ws-a', {
      key: 'conn-ws-a',
      connectorId: '__json__',
      kind: 'json',
      name: 'srva',
      serverName: 'srva',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-ws-b', {
      key: 'conn-ws-b',
      connectorId: '__json__',
      kind: 'json',
      name: 'srvb',
      serverName: 'srvb',
      transport: 'stdio',
      command: 'node',
      args: ['-e', ''],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-oauth-hung', global: false, projects: ['ws-a'] },
        { connectionKey: 'conn-oauth-ok', global: false, projects: ['ws-ok'] },
        { connectionKey: 'conn-sess-hung', global: false, projects: ['ws-a'] },
        { connectionKey: 'conn-sess-ok', global: false, projects: ['ws-a'] },
        { connectionKey: 'conn-ws-a', global: false, projects: ['ws-a'] },
        { connectionKey: 'conn-ws-b', global: false, projects: ['ws-b'] },
      ],
    });

    const activeTools = new Set();
    const loaderEvents = [];
    const loaderEntries = new Map();
    const registeredCommands = new Map();
    let currentCwd = join(tmpDir, 'proj-a');
    const sessionA = { id: 'sess-a', header: { cwd: currentCwd } };
    const sessionOld = { id: 'sess-old', header: { cwd: join(tmpDir, 'proj-a') } };
    const sessionOk = { id: 'sess-ok', header: { cwd: join(tmpDir, 'proj-ok') } };
    const agentA = { id: 'agent-a', session: sessionA };
    const agentOld = { id: 'agent-old', session: sessionOld };
    const agentOk = { id: 'agent-ok', session: sessionOk };
    const agents = [agentA, agentOld, agentOk];
    let hangOauthHungDisable = false;
    let hangOauthHungEnable = false;
    let hangSessHungDisable = false;
    let pauseSrvBDisable = false;
    let releaseSrvBDisable = null;
    let tokenRefreshCount = 0;

    globalThis.fetch = async (url) => {
      const textUrl = String(url);
      if (textUrl.includes('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          issuer: 'https://oauth.example.test',
          authorization_endpoint: 'https://oauth.example.test/authorize',
          token_endpoint: 'https://oauth.example.test/token',
          registration_endpoint: 'https://oauth.example.test/register',
          revocation_endpoint: 'https://oauth.example.test/revoke',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (textUrl === 'https://oauth.example.test/token') {
        tokenRefreshCount += 1;
        // Second refresh checks that scheduleRefresh still ran after conn-oauth-hung timed out;
        // first token expires quickly (1150ms) with refreshSkewMs=1000 -> ~150ms second refresh.
        const expiresIn = tokenRefreshCount === 1 ? 1 : 3600;
        return new Response(JSON.stringify({
          access_token: `tok-v${tokenRefreshCount + 1}`,
          refresh_token: `ref-v${tokenRefreshCount + 1}`,
          expires_in: expiresIn,
          token_type: 'Bearer',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch url: ${textUrl}`);
    };

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('commands', {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    });
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, disabled: entry.disabled, auth: entry.config?.headers?.Authorization ?? null });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (disabled && cfg.serverName === 'oauthhung' && hangOauthHungDisable) {
          await new Promise(() => {});
        }
        if (!disabled && cfg.serverName === 'oauthhung' && hangOauthHungEnable) {
          await new Promise(() => {});
        }
        if (disabled && cfg.serverName === 'sesshung' && hangSessHungDisable) {
          await new Promise(() => {});
        }
        if (disabled && cfg.serverName === 'srvb' && pauseSrvBDisable) {
          await new Promise((resolve) => { releaseSrvBDisable = resolve; });
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', id, serverName: cfg.serverName, disabled, auth: cfg?.headers?.Authorization ?? null });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        loaderEntries.delete(id);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-a', path: join(tmpDir, 'proj-a'), sessionIds: ['agent-a', 'sess-a', 'agent-old', 'sess-old'] },
        { id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: [] },
        { id: 'ws-ok', path: join(tmpDir, 'proj-ok'), sessionIds: ['agent-ok', 'sess-ok'] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 110,
      requestTimeoutMs: 60,
      refreshSkewMs: 1_000,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;
    assert.equal(activeTools.has('mcp__oauthhung__ping'), true);
    assert.equal(activeTools.has('mcp__oauthok__ping'), true);
    assert.equal(activeTools.has('mcp__srvb__ping'), false);

    // Keep oauthok alive with a turn/start right before oauthhung enters hung TTL disable,
    // and activate both session connections (sesshung & sessok) in ws-a.
    const mcpCmd = registeredCommands.get('mcp');
    assert.ok(mcpCmd, '/mcp command must be registered');
    await mcpCmd.handler({ rawInput: '/mcp sesshung sessok', agent: agentOld });
    assert.equal(activeTools.has('mcp__sesshung__ping'), true);
    assert.equal(activeTools.has('mcp__sessok__ping'), true);

    hangOauthHungDisable = true;
    await new Promise((resolve) => setTimeout(resolve, 65));
    ctx.emit('session/event', sessionOk, { type: 'turn/start', data: { turn: 1 } });
    // Wait past oauthhung's 110ms idle TTL so oauthhung enters hung disable while oauthok was reset by sessionOk.
    await new Promise((resolve) => setTimeout(resolve, 70));

    // Wait for OAuth refresh #1 (blocked on oauthhung only up to requestTimeoutMs=60ms) AND refresh #2
    // (proving scheduleRefresh was not blocked by oauthhung's hung disable).
    const refreshDeadline = Date.now() + 2_500;
    while (tokenRefreshCount < 2 && Date.now() < refreshDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (tokenRefreshCount >= 1) {
        // Keep oauthok alive across the short test wait.
        ctx.emit('session/event', sessionOk, { type: 'turn/start', data: { turn: 2 } });
      }
    }
    assert.ok(tokenRefreshCount >= 2, `scheduleRefresh must keep running after hung sibling disable (count=${tokenRefreshCount})`);
    const oauthOkUpdates = loaderEvents.filter((e) => e.serverName === 'oauthok' && e.disabled === false);
    assert.ok(oauthOkUpdates.some((e) => e.auth === 'Bearer tok-v2'), 'sibling oauthok must receive tok-v2 immediately');

    // P2-1: Drop agentOld so both sesshung and sessok lose all refs when sessionA switches from ws-a to ws-b;
    // sesshung hangs forever in disable, yet sessok AND old-workspace governed srva must still release,
    // and srvb must wake after releaseBudgetMs (60ms).
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeTools.has('mcp__srva__ping'), true, 'srva must be active in ws-a before directory change');
    hangSessHungDisable = true;
    agents.splice(agents.indexOf(agentOld), 1);
    currentCwd = join(tmpDir, 'proj-b');
    ctx.emit('session/event', sessionA, { type: 'working-directory/change', data: { cwd: currentCwd } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(activeTools.has('mcp__sessok__ping'), false, 'hung sesshung must not block releasing sibling sessok');
    assert.equal(activeTools.has('mcp__srva__ping'), false, 'hung sesshung must not block releasing old-workspace always srva');
    assert.equal(activeTools.has('mcp__srvb__ping'), true, 'hung sesshung must not block waking srvb on directory change');

    // P2-2: Pause srvb's idle-ttl disable in flight, then invoke /mcp srvb before dormantKeys is marked.
    pauseSrvBDisable = true;
    releaseSrvBDisable = null;
    const disableDeadline = Date.now() + 500;
    while (typeof releaseSrvBDisable !== 'function' && Date.now() < disableDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(typeof releaseSrvBDisable, 'function', 'srvb idle-ttl disable must be paused in flight');
    loaderEvents.length = 0;

    const slashWakePromise = mcpCmd.handler({ rawInput: '/mcp srvb', agent: agentA });
    await new Promise((resolve) => setTimeout(resolve, 15));
    pauseSrvBDisable = false;
    releaseSrvBDisable();
    const slashWakeRes = await slashWakePromise;
    assert.equal(slashWakeRes.kind, 'success');
    assert.match(slashWakeRes.text, /已唤醒休眠的自动注入连接.*srvb/);
    assert.doesNotMatch(slashWakeRes.text, /无需手动激活/);
    assert.equal(activeTools.has('mcp__srvb__ping'), true, '/mcp srvb during in-flight TTL disable must restore srvb');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: OAuth refresh bounds hung Host provision() update, reschedules next refresh, and /mcp survives OAuth preemption', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-oauth-prov-hung-'));
  const prevDshHome = process.env.DSH_HOME;
  const origFetch = globalThis.fetch;
  process.env.DSH_HOME = tmpDir;

  try {
    const ctx = new Context();
    const storage = makeFakeStorageDomain();
    const seededDomain = await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const now = Date.now();
    const grantKey = 'grant:default:prov-hung';
    await seededDomain.tables.get('grants').put(grantKey, {
      key: grantKey,
      issuer: 'https://oauth.example.test',
      clientId: 'client-1',
      tokenEndpointAuthMethod: 'none',
      scope: 'mcp:tools',
      account: 'default',
      accessToken: 'tok-v1',
      accessTokenExpiresAt: now + 1_120,
      refreshToken: 'ref-v1',
      authorizedResources: ['https://mcp.example.test/mcp'],
      connectorIds: ['__json__'],
      updatedAt: now - 5_000,
    });
    await seededDomain.tables.get('connections').put('conn-prov-hung', {
      key: 'conn-prov-hung',
      connectorId: '__json__',
      kind: 'json',
      name: 'provhung',
      serverName: 'provhung',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/hung',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-prov-ok', {
      key: 'conn-prov-ok',
      connectorId: '__json__',
      kind: 'json',
      name: 'provok',
      serverName: 'provok',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/ok',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connections').put('conn-slash-race', {
      key: 'conn-slash-race',
      connectorId: '__json__',
      kind: 'json',
      name: 'slashrace',
      serverName: 'slashrace',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/race',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    });
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'conn-prov-hung', global: false, projects: ['ws-main'] },
        { connectionKey: 'conn-prov-ok', global: false, projects: ['ws-main'] },
        { connectionKey: 'conn-slash-race', global: false, projects: ['ws-race'] },
      ],
    });

    const activeTools = new Set();
    const loaderEvents = [];
    const loaderEntries = new Map();
    const registeredCommands = new Map();
    const sessionMain = { id: 'sess-main', header: { cwd: join(tmpDir, 'proj-main') } };
    const sessionRace = { id: 'sess-race', header: { cwd: join(tmpDir, 'proj-race') } };
    const agentMain = { id: 'agent-main', session: sessionMain };
    const agentRace = { id: 'agent-race', session: sessionRace };
    const agents = [agentMain, agentRace];
    let hangProvHungUpdate = false;
    let pauseSlashRaceDisable = false;
    let releaseSlashRaceDisable = null;
    let tokenRefreshCount = 0;

    globalThis.fetch = async (url) => {
      const textUrl = String(url);
      if (textUrl.includes('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          issuer: 'https://oauth.example.test',
          authorization_endpoint: 'https://oauth.example.test/authorize',
          token_endpoint: 'https://oauth.example.test/token',
          registration_endpoint: 'https://oauth.example.test/register',
          revocation_endpoint: 'https://oauth.example.test/revoke',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (textUrl === 'https://oauth.example.test/token') {
        tokenRefreshCount += 1;
        const expiresIn = tokenRefreshCount === 1 ? 1 : 3600;
        return new Response(JSON.stringify({
          access_token: `tok-v${tokenRefreshCount + 1}`,
          refresh_token: `ref-v${tokenRefreshCount + 1}`,
          expires_in: expiresIn,
          token_type: 'Bearer',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`unexpected fetch url: ${textUrl}`);
    };

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('commands', {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    });
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, serverName: entry.config.serverName, disabled: entry.disabled, auth: entry.config?.headers?.Authorization ?? null });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        if (!disabled && cfg.serverName === 'provhung' && hangProvHungUpdate) {
          await new Promise(() => {});
        }
        if (disabled && cfg.serverName === 'slashrace' && pauseSlashRaceDisable) {
          await new Promise((resolve) => { releaseSlashRaceDisable = resolve; });
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', id, serverName: cfg.serverName, disabled, auth: cfg?.headers?.Authorization ?? null });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        loaderEntries.delete(id);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-main', path: join(tmpDir, 'proj-main'), sessionIds: ['agent-main', 'sess-main'] },
        { id: 'ws-race', path: join(tmpDir, 'proj-race'), sessionIds: ['agent-race', 'sess-race'] },
      ],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 80,
      requestTimeoutMs: 60,
      refreshSkewMs: 1_000,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;
    assert.equal(activeTools.has('mcp__provhung__ping'), true);
    assert.equal(activeTools.has('mcp__provok__ping'), true);
    assert.equal(activeTools.has('mcp__slashrace__ping'), true);

    // Wait for slashrace to enter paused TTL disable BEFORE refresh #1 fires (~120ms),
    // while keeping provhung + provok alive so provhung hits hung provision() during refresh #1.
    pauseSlashRaceDisable = true;
    releaseSlashRaceDisable = null;
    hangProvHungUpdate = true;
    await new Promise((resolve) => setTimeout(resolve, 45));
    ctx.emit('session/event', sessionMain, { type: 'turn/start', data: { turn: 1 } });

    const disableDeadline = Date.now() + 500;
    while (typeof releaseSlashRaceDisable !== 'function' && Date.now() < disableDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(typeof releaseSlashRaceDisable, 'function', 'slashrace must pause in TTL disable');

    // Explicit /mcp slashrace arrives FIRST while disable is paused, BEFORE refresh #1 enters OAuth barrier.
    const mcpCmd = registeredCommands.get('mcp');
    const slashPromise = mcpCmd.handler({ rawInput: '/mcp slashrace', agent: agentRace });

    // Wait for refresh #1 to fetch token (provhung enters hung provision(), slashrace enters external barrier behind /mcp),
    // then release slashrace disable. Refresh #1 bounds provhung to 60ms so refresh #2 still fires!
    const r1Deadline = Date.now() + 1_500;
    while (tokenRefreshCount < 1 && Date.now() < r1Deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(tokenRefreshCount >= 1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    pauseSlashRaceDisable = false;
    releaseSlashRaceDisable();

    const slashRes = await slashPromise;
    assert.equal(slashRes.kind, 'success');
    assert.match(slashRes.text, /已唤醒休眠的自动注入连接.*slashrace/);
    assert.doesNotMatch(slashRes.text, /无需手动激活/);
    assert.equal(activeTools.has('mcp__slashrace__ping'), true, '/mcp must still wake slashrace even after OAuth preemption');

    // Wait for refresh #2 (proving hung provision() on provhung did not block scheduleRefresh or clear refreshPromise).
    const r2Deadline = Date.now() + 2_000;
    while (tokenRefreshCount < 2 && Date.now() < r2Deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ctx.emit('session/event', sessionMain, { type: 'turn/start', data: { turn: 2 } });
    }
    assert.ok(tokenRefreshCount >= 2, `scheduleRefresh must advance past hung provision() (count=${tokenRefreshCount})`);
    const provOkUpdates = loaderEvents.filter((e) => e.serverName === 'provok' && e.disabled === false);
    assert.ok(provOkUpdates.some((e) => e.auth === 'Bearer tok-v2'), 'provok must still receive tok-v2');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: runtime-imported project-scoped always connection reclaims on session exit even with idleReleaseTtlMs=0', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-runtime-import-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  try {
    const ctx = new Context();
    const storage = makeFakeStorageDomain();
    await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });

    const activeTools = new Set();
    const loaderEntries = new Map();
    const loaderEvents = [];
    const registeredTools = new Map();
    const sessionA = { id: 'sess-a', header: { cwd: join(tmpDir, 'proj-a') } };
    const agentA = { id: 'agent-a', session: sessionA };
    const agents = [agentA];

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: (def) => {
        if (def?.name) registeredTools.set(def.name, def);
        return () => {};
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, serverName: entry.config.serverName, disabled: entry.disabled });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', id, serverName: cfg.serverName, disabled });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        loaderEntries.delete(id);
        if (cur?.options?.config?.serverName) {
          activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
        }
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-a', path: join(tmpDir, 'proj-a'), sessionIds: ['agent-a', 'sess-a'] },
        { id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: [] },
      ],
      get: (id) => (id === 'ws-a' || id === 'ws-b' ? { id } : null),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 0,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    const importTool = registeredTools.get('mcp_connector_import_json');
    assert.ok(importTool, 'mcp_connector_import_json must be registered');
    const importRes = await importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          runtimealways: { command: 'node', args: ['-e', 'rt'] },
        },
      }),
      scope: 'project',
      workspaceId: 'ws-a',
    });
    assert.equal(importRes.ok, true);
    assert.equal(activeTools.has('mcp__runtimealways__ping'), true, 'runtime-imported project connection must start active in ws-a');

    // Switch last agent out of ws-a -> with idleReleaseTtlMs=0, scope governance must still reclaim it immediately!
    ctx.emit('session/event', sessionA, { type: 'working-directory/change', data: { cwd: join(tmpDir, 'proj-b') } });
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(activeTools.has('mcp__runtimealways__ping'), false, 'runtime-imported project always connection must reclaim when last ws-a session exits');
    assert.deepEqual(
      loaderEvents.filter((e) => e.serverName === 'runtimealways').map((e) => e.disabled),
      [false, true],
    );

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: last session exiting BEFORE first-time runtime import finishes still reclaims with idleReleaseTtlMs=0', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-smoke-early-exit-import-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  try {
    const ctx = new Context();
    const storage = makeFakeStorageDomain();
    await storage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });

    const activeTools = new Set();
    const loaderEntries = new Map();
    const loaderEvents = [];
    const registeredTools = new Map();
    const sessionA = { id: 'sess-a', header: { cwd: join(tmpDir, 'proj-a') } };
    const agentA = { id: 'agent-a', session: sessionA };
    const agents = [agentA];
    let releaseSlowCreate = null;

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: (def) => {
        if (def?.name) registeredTools.set(def.name, def);
        return () => {};
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        if (entry?.config?.serverName === 'slowimport') {
          await new Promise((resolve) => { releaseSlowCreate = resolve; });
        }
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        loaderEvents.push({ op: 'create', id: entry.id, serverName: entry.config.serverName, disabled: entry.disabled });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const disabled = patch.disabled ?? cur.options.disabled;
        const cfg = patch.config ?? cur.options.config;
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        loaderEvents.push({ op: 'update', id, serverName: cfg.serverName, disabled });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        loaderEntries.delete(id);
        if (cur?.options?.config?.serverName) {
          activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
        }
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-a', path: join(tmpDir, 'proj-a'), sessionIds: ['agent-a', 'sess-a'] },
        { id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: [] },
      ],
      get: (id) => (id === 'ws-a' || id === 'ws-b' ? { id } : null),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: false,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 0,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    const importTool = registeredTools.get('mcp_connector_import_json');
    assert.ok(importTool, 'mcp_connector_import_json must be registered');

    const importPromise = importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          slowimport: { command: 'node', args: ['-e', 'slow'] },
        },
      }),
      scope: 'project',
      workspaceId: 'ws-a',
    });

    const deadline = Date.now() + 2000;
    while (!releaseSlowCreate && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(typeof releaseSlowCreate, 'function', 'import must enter loader.create before persistRecord');

    // Last ws-a session exits BEFORE slowimport is persisted into state.connections.
    ctx.emit('session/event', sessionA, { type: 'working-directory/change', data: { cwd: join(tmpDir, 'proj-b') } });
    await new Promise((resolve) => setTimeout(resolve, 40));

    releaseSlowCreate();
    const importRes = await importPromise;
    assert.equal(importRes.ok, true);

    assert.equal(
      activeTools.has('mcp__slowimport__ping'),
      false,
      'first-time project import must reclaim immediately when last session exited before commit',
    );
    assert.deepEqual(
      loaderEvents.filter((e) => e.serverName === 'slowimport').map((e) => e.disabled),
      [false, true],
    );

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/**
 * T4 宿主契约冒烟：真实 Cordis + app.asar 依赖下加载插件，并按真实
 * `@deepseek-ai/dsh-tools` 的 `tools.register()` 契约逐条校验注册。
 *
 * 背景（当年 T4 宿主加载失败的根因）：真实的 `Tools.register()`
 * （app.asar 内 @deepseek-ai/dsh-tools/src/index.ts）强制要求
 * `definition.output = { schema, render, presentationMeta? }`，缺失即抛
 * `TypeError: tool "..." must declare output { schema, render }`。该异常发生在
 * `apply()` 内部同步注册阶段，直接导致插件加载失败；而单测里的
 * `tools.register` 是空实现（不校验），所以「单测全绿、宿主 apply 失败」。
 * 这里把真实契约内置成断言，任何新增工具漏声明 output 都会在此用例失败。
 */
test('smoke: T4 cold/warm tools apply under the real dsh-tools ToolsService.register contract', async (t) => {
  if (
    !asarStatus.ok
    || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))
    || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'))
  ) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, { ToolsService, validateJsonSchemaValue }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-tools'),
    import('../lib/index.js'),
  ]);

  for (const compactManagementTools of [false, true]) {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-t4-smoke-'));
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = tmpDir;

    const ctx = new Context();
    try {
      ctx.provide('systemPrompt', {
        tools: () => () => {},
        section: () => () => {},
      });
      await ctx.plugin(ToolsService);
      ctx.provide('storageDomain', makeFakeStorageDomain());
      ctx.provide('loader', {
        entries: () => [],
        resolve: () => { throw new Error('no entries'); },
        create: async () => {},
        update: async () => {},
        remove: async () => {},
        disable: async () => {},
        enable: async () => {},
      });
      ctx.provide('workspaceRegistry', { list: () => [], get: () => null, findByPath: () => null });

      const errors = [];
      ctx.on('internal/error', (err) => errors.push(err?.stack || err?.message || String(err)));
      const fork = ctx.plugin(plugin, {
        catalogUrl: '',
        persistSecrets: false,
        openBrowser: false,
        compactManagementTools,
        __sessionToolGrantsDisabled: true,
        __metricsDisabled: true,
      });
      await fork;

      assert.deepEqual(errors, [], `unexpected Cordis internal errors (compact=${compactManagementTools}): ${errors.join('; ')}`);

      const defs = ctx.tools.definitions();
      const registered = new Map(defs.map((def) => [def.name, def]));
      const expectedCount = compactManagementTools ? 3 : 27;
      assert.equal(registered.size, expectedCount, `expected ${expectedCount} tools registered for compact=${compactManagementTools}, got ${registered.size}: ${[...registered.keys()].join(', ')}`);

      // T4 能力：唤醒工具与刷新目录动作必须真的通过真实 ToolsService.register 校验。
      const warm = registered.get('mcp_connector_warm');
      assert.ok(warm, `mcp_connector_warm must be registered (compact=${compactManagementTools})`);
      assert.deepEqual(warm.parameters.required, ['connectionKey', 'publicName']);
      assert.equal(warm.parameters.additionalProperties, false);
      const sessionTools = registered.get('mcp_connector_session_tools');
      assert.ok(sessionTools, `mcp_connector_session_tools must be registered (compact=${compactManagementTools})`);
      assert.ok(sessionTools.parameters.properties.action.enum.includes('refresh-catalog'), 'session tools must expose refresh-catalog');

      // 外部 MCP 同步工具：必须带完整 output 契约，且 compact 模式不暴露。
      const syncExternal = registered.get('mcp_connector_sync_external');
      if (compactManagementTools) {
        assert.equal(syncExternal, undefined, 'compact mode must not expose mcp_connector_sync_external');
      } else {
        assert.ok(syncExternal, 'mcp_connector_sync_external must be registered under the real dsh-tools contract');
        assert.ok(syncExternal.output && typeof syncExternal.output.render === 'function');
        assert.deepEqual(syncExternal.parameters.required, ['action']);
        assert.deepEqual(syncExternal.parameters.properties.action.enum, ['scan', 'import']);
        assert.equal(syncExternal.parameters.additionalProperties, false);
        validateJsonSchemaValue(syncExternal.output.schema, { ok: true, message: 'x', detail: { items: [], skipped: [] } });
      }

      // 真实 dsh-tools validateJsonSchemaValue 校验成功与失败输出结构。
      const readyOut = { ready: true, nextInferenceBoundary: true };
      validateJsonSchemaValue(warm.output.schema, readyOut);
      const readyRender = warm.output.render({ publicName: 'mcp__fixture__ping' }, readyOut);
      assert.match(JSON.stringify(readyRender), /mcp__fixture__ping/);

      const warmResult = await warm.execute({ connectionKey: 'missing', publicName: 'mcp__missing__ping' }, {});
      assert.equal(warmResult.ok, false);
      assert.equal(warmResult.code, 'CONNECTION_NOT_FOUND');
      validateJsonSchemaValue(warm.output.schema, warmResult);
      const failedRender = warm.output.render({ publicName: 'mcp__missing__ping' }, warmResult);
      assert.match(JSON.stringify(failedRender), /mcp__missing__ping|连接/);

      const provided = ctx.get?.('mcpConnectorCallLifecycle') ?? ctx.reflect?.get?.('mcpConnectorCallLifecycle') ?? null;
      assert.ok(provided, 'mcpConnectorCallLifecycle must be provided');
      assert.equal(typeof provided.beginCall, 'function');
      assert.equal(typeof provided.endCall, 'function');
      assert.equal(typeof provided.subscribeLifecycle, 'function');
      assert.equal(provided.getCallLifecycle('missing').inFlightCalls, 0);

      await fork.dispose();
      await ctx.fiber.dispose();
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('smoke: P1-3 snapshot provision failure rollback restores original enabled fingerprint and original args', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-t4-p13-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  try {
    const baseStorage = makeFakeStorageDomain();
    const seededDomain = await baseStorage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const dormantSnapRec = {
      key: 'conn-snap-dormant',
      connectorId: '__json__',
      kind: 'json',
      name: 'snapdormant',
      serverName: 'snapdormant',
      transport: 'stdio',
      command: 'node',
      args: ['-e', 'snap-orig'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const failTargetRec = {
      key: 'conn-fail-target',
      connectorId: '__json__',
      kind: 'json',
      name: 'failtarget',
      serverName: 'failtarget',
      transport: 'stdio',
      command: 'node',
      args: ['-e', 'orig'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    };
    await seededDomain.tables.get('connections').put(dormantSnapRec.key, dormantSnapRec);
    await seededDomain.tables.get('connections').put(failTargetRec.key, failTargetRec);
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: dormantSnapRec.key, global: false, projects: ['ws-snap'] },
        { connectionKey: failTargetRec.key, global: false, projects: ['ws-b'] },
      ],
    });
    await seededDomain.tables.get('snapshots').put('snap-fail-prov', {
      key: 'snap-fail-prov',
      createdAt: 500,
      updatedAt: 500,
      reason: 'manual',
      targetKeys: [dormantSnapRec.key, failTargetRec.key],
      records: [
        { ...dormantSnapRec, args: ['-e', 'snap-v2'] },
        { ...failTargetRec, args: ['-e', 'fail-prov'] },
      ],
      absentKeys: [],
    });

    const ctx = new Context();
    const activeTools = new Set();
    const loaderEntries = new Map();
    const registeredTools = new Map();
    const sessionSnap = { id: 'sess-snap', header: { cwd: join(tmpDir, 'proj-snap') } };
    const sessionB = { id: 'sess-b', header: { cwd: join(tmpDir, 'proj-b') } };
    const agents = [{ id: 'agent-b', session: sessionB }];
    let failUpdateServer = null;

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: (def) => {
        if (def?.name) registeredTools.set(def.name, def);
        return () => {};
      },
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', baseStorage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const cfg = patch.config ?? cur.options.config;
        const disabled = patch.disabled ?? cur.options.disabled;
        if (failUpdateServer && cfg.serverName === failUpdateServer && disabled === false) {
          throw new Error(`simulated provision failure on ${cfg.serverName}`);
        }
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        loaderEntries.delete(id);
        if (cur?.options?.config?.serverName) activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-snap', path: join(tmpDir, 'proj-snap'), sessionIds: [] },
        { id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: ['agent-b', 'sess-b'] },
      ],
      get: (id) => (id === 'ws-snap' || id === 'ws-b' ? { id } : null),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 0,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    const snapshotTool = registeredTools.get('mcp_connector_snapshot');
    assert.ok(snapshotTool);
    assert.equal(activeTools.has('mcp__snapdormant__ping'), false, 'snapdormant must start dormant');
    failUpdateServer = 'failtarget';
    const restoreRes = await snapshotTool.execute({ action: 'restore', snapshotId: 'snap-fail-prov' });
    failUpdateServer = null;
    assert.equal(restoreRes.ok, false);
    assert.equal(activeTools.has('mcp__snapdormant__ping'), false);

    agents.push({ id: 'agent-snap', session: sessionSnap });
    ctx.emit('session/event', sessionSnap, { type: 'turn/start', data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activeTools.has('mcp__snapdormant__ping'), true, 'rolled-back dormant snapdormant must wake immediately without generation mismatch');
    const snapEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'snapdormant');
    assert.deepEqual(snapEntry?.options?.config?.args?.slice(-2), ['-e', 'snap-orig'], 'awakened snapdormant must carry original snap-orig args');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: P1-4 cross-process disk GrantJournal adoption updates configFingerprint without touching grants table', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, { GrantJournal }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/grant-journal.js'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-t4-p14-'));
  const journalDir = join(tmpDir, 'grant-journal');
  const prevDshHome = process.env.DSH_HOME;
  const origFetch = globalThis.fetch;
  process.env.DSH_HOME = tmpDir;

  try {
    const baseStorage = makeFakeStorageDomain();
    const seededDomain = await baseStorage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const now = Date.now();
    const grantKey = 'oauth:default:https://issuer.example.test:cid:read';
    await seededDomain.tables.get('grants').put(grantKey, {
      key: grantKey,
      issuer: 'https://issuer.example.test',
      clientId: 'cid',
      scope: 'read',
      account: 'default',
      accessToken: 'tok-v1',
      accessTokenExpiresAt: now + 180,
      refreshToken: 'ref-v1',
      authorizedResources: ['https://mcp.example.test/mcp'],
      connectorIds: ['__json__'],
      updatedAt: now - 5_000,
    });
    const dormantOAuthRec = {
      key: 'conn-journal-oauth',
      connectorId: '__json__',
      kind: 'json',
      name: 'journaloauth',
      serverName: 'journaloauth',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/mcp',
      headers: {},
      auth: { mode: 'oauth', grantKey },
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    };
    await seededDomain.tables.get('connections').put(dormantOAuthRec.key, dormantOAuthRec);
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: dormantOAuthRec.key, global: false, projects: ['ws-a'] },
      ],
    });

    const ctx = new Context();
    const activeTools = new Set();
    const loaderEntries = new Map();
    const sessionA = { id: 'sess-a', header: { cwd: join(tmpDir, 'proj-a') } };
    const agents = [];

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    const grantWritesDuringAdoption = [];
    let trackGrantWrites = false;
    const trackedStorageDomain = {
      async open(schema) {
        const opened = await baseStorage.open(schema);
        const grantsTable = opened.tables.get('grants');
        if (grantsTable) {
          const origPut = grantsTable.put.bind(grantsTable);
          const origDelete = grantsTable.delete.bind(grantsTable);
          grantsTable.put = async (key, value) => {
            if (trackGrantWrites && key === grantKey) {
              grantWritesDuringAdoption.push({ op: 'put', key });
            }
            return origPut(key, value);
          };
          grantsTable.delete = async (key) => {
            if (trackGrantWrites && key === grantKey) {
              grantWritesDuringAdoption.push({ op: 'delete', key });
            }
            return origDelete(key);
          };
        }
        return opened;
      },
    };
    ctx.provide('storageDomain', trackedStorageDomain);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const cfg = patch.config ?? cur.options.config;
        const disabled = patch.disabled ?? cur.options.disabled;
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        loaderEntries.delete(id);
        if (cur?.options?.config?.serverName) activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-a', path: join(tmpDir, 'proj-a'), sessionIds: [] }],
      get: (id) => (id === 'ws-a' ? { id } : null),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    globalThis.fetch = async (url) => {
      throw new Error(`unexpected fetch to ${url} when journal adopted cross-process token`);
    };

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      __grantJournalDir: journalDir,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 0,
      refreshSkewMs: 30,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;
    assert.equal(activeTools.has('mcp__journaloauth__ping'), false, 'journaloauth must start dormant');

    const originalGrantRow = structuredClone(await seededDomain.tables.get('grants').get(grantKey));
    assert.equal(originalGrantRow?.accessToken, 'tok-v1');
    trackGrantWrites = true;
    const externalJournal = new GrantJournal({ rootDir: journalDir });
    await externalJournal.put({
      key: grantKey,
      issuer: 'https://issuer.example.test',
      clientId: 'cid',
      scope: 'read',
      account: 'default',
      accessToken: 'tok-cross-proc',
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: 'ref-v2',
      authorizedResources: ['https://mcp.example.test/mcp'],
      connectorIds: ['__json__'],
      updatedAt: Date.now() + 1_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    agents.push({ id: 'agent-a', session: sessionA });
    ctx.emit('session/event', sessionA, { type: 'turn/start', data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activeTools.has('mcp__journaloauth__ping'), true, 'journaloauth must wake cleanly after disk GrantJournal adoption');
    const oauthEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'journaloauth');
    assert.equal(oauthEntry?.options?.config?.headers?.Authorization, 'Bearer tok-cross-proc');
    const grantRowAfterAdoption = await seededDomain.tables.get('grants').get(grantKey);
    assert.deepEqual(grantRowAfterAdoption, originalGrantRow, 'adopting cross-process GrantJournal token must not rewrite persisted grants table row');
    assert.deepEqual(grantWritesDuringAdoption, [], 'adopting cross-process GrantJournal token must make zero put/delete calls on target grant row');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: P1-2 tokenless tools/execute lease blocks idle-ttl release until completion and settles via noteCallSettled', async (t) => {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip(`app.asar dependencies unavailable: ${asarStatus.reason || 'missing extracted packages'}`);
    return;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-t4-p12-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;

  try {
    const baseStorage = makeFakeStorageDomain();
    const seededDomain = await baseStorage.open({
      tables: {
        connections: {},
        grants: {},
        catalog: {},
        snapshots: {},
        governance: {},
        connection_scopes: {},
        tool_catalog: {},
        connection_statistics: {},
        domain_groups: {},
        tool_injection_overrides: {},
      },
    });
    const tokenlessRec = {
      key: 'conn-tokenless',
      connectorId: '__json__',
      kind: 'json',
      name: 'tokenless',
      serverName: 'tokenless',
      transport: 'stdio',
      command: 'node',
      args: ['-e', 'orig'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: 1000,
      updatedAt: 1000,
    };
    await seededDomain.tables.get('connections').put(tokenlessRec.key, tokenlessRec);
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [{ connectionKey: tokenlessRec.key, global: false, projects: ['ws-b'] }],
    });

    const ctx = new Context();
    const activeTools = new Set();
    const loaderEntries = new Map();
    const sessionB = { id: 'sess-b', header: { cwd: join(tmpDir, 'proj-b') } };
    const agents = [{ id: 'agent-b', session: sessionB }];
    let disableCalls = 0;

    ctx.provide('tools', {
      definitions: () => [...activeTools].map((name) => ({ name })),
      register: () => () => {},
      guard: () => () => {},
      restrict: () => () => {},
    });
    ctx.provide('storageDomain', baseStorage);
    ctx.provide('loader', {
      entries: () => [...loaderEntries.values()],
      resolve: (id) => {
        const found = loaderEntries.get(id);
        if (!found) throw new Error(`missing entry ${id}`);
        return found;
      },
      create: async (entry) => {
        loaderEntries.set(entry.id, { id: entry.id, options: { name: entry.name, config: entry.config, disabled: entry.disabled } });
        if (!entry.disabled) activeTools.add(`mcp__${entry.config.serverName}__ping`);
      },
      update: async (id, patch) => {
        const cur = loaderEntries.get(id);
        const cfg = patch.config ?? cur.options.config;
        const disabled = patch.disabled ?? cur.options.disabled;
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) {
          disableCalls += 1;
          activeTools.delete(toolName);
        } else {
          activeTools.add(toolName);
        }
      },
      remove: async (id) => {
        const cur = loaderEntries.get(id);
        loaderEntries.delete(id);
        if (cur?.options?.config?.serverName) activeTools.delete(`mcp__${cur.options.config.serverName}__ping`);
      },
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-b', path: join(tmpDir, 'proj-b'), sessionIds: ['agent-b', 'sess-b'] }],
      get: (id) => (id === 'ws-b' ? { id } : null),
      findByPath: () => null,
    });
    ctx.provide('agents', {
      list: () => agents,
      get: (id) => agents.find((a) => a.id === id),
    });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      deferAlwaysUntilWorkspace: true,
      idleReleaseTtlMs: 45,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    assert.equal(activeTools.has('mcp__tokenless__ping'), true);
    const disableBeforeCall = disableCalls;
    let releaseCall;
    const callPromise = ctx.serial('tools/execute', { name: 'mcp__tokenless__ping' }, () => new Promise((resolve) => {
      releaseCall = () => resolve({ ok: true });
    }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(activeTools.has('mcp__tokenless__ping'), true, 'tokenless active lease must suspend/block idle-ttl release while running');
    assert.equal(disableCalls, disableBeforeCall);
    releaseCall();
    await callPromise;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(activeTools.has('mcp__tokenless__ping'), false, 'after tokenless call ends, noteCallSettled must resume TTL and reclaim');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
