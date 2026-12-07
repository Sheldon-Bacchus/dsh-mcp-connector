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
    await domainBound.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [{ connectionKey: 'conn-hang', global: false, projects: ['ws-hang'] }],
    });
    const hangEntries = new Map();
    const hangAgents = [];
    ctxBound.provide('tools', {
      definitions: () => [],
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
      create: () => new Promise(() => {}),
      update: async () => {},
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctxBound.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-hang', path: join(tmpDir, 'proj-hang'), sessionIds: [] }],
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
    hangAgents.push(hangAgent);
    const t0 = Date.now();
    await ctxBound.serial('agent/created', { agent: hangAgent, source: 'new' });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `agent/created bounded wait must not hang (elapsed=${elapsedMs}ms)`);
    await forkBound.dispose();
    await ctxBound.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smoke: batch persist failure rollback restores dormant original config and active always TTL', async (t) => {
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
    let failSecondPut = false;
    const storage = {
      async open(schema) {
        const opened = await baseStorage.open(schema);
        const connTable = opened.tables.get('connections');
        const origPut = connTable.put.bind(connTable);
        connTable.put = async (key, value) => {
          if (failSecondPut && value?.serverName === 'batchtwo') {
            throw new Error('simulated storage write failure on batchtwo');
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
    // batchone: originally dormant (project-scoped to ws-dormant with 0 agents)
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
    // batchtwo: originally active global always with short TTL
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
    await seededDomain.tables.get('connection_scopes').put('active', {
      key: 'active',
      version: 1,
      revision: 1,
      updatedAt: 1000,
      history: [],
      bindings: [
        { connectionKey: 'json-batchone', global: false, projects: ['ws-dormant'] },
        { connectionKey: 'json-batchtwo', global: true, projects: [] },
      ],
    });

    const activeTools = new Set();
    const loaderEntries = new Map();
    const registeredTools = new Map();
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
        loaderEntries.set(id, { id, options: { ...cur.options, config: cfg, disabled } });
        const toolName = `mcp__${cfg.serverName}__ping`;
        if (disabled) activeTools.delete(toolName);
        else activeTools.add(toolName);
      },
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    });
    ctx.provide('workspaceRegistry', {
      list: () => [{ id: 'ws-dormant', path: join(tmpDir, 'proj-dormant'), sessionIds: [] }],
      get: (id) => ({ id }),
      findByPath: () => null,
    });
    ctx.provide('agents', { list: () => [], get: () => undefined });

    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      idleReleaseTtlMs: 70,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
    });
    await fork;

    assert.equal(activeTools.has('mcp__batchone__ping'), false, 'batchone should start dormant');
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true, 'batchtwo should start active');

    // Import batch updating BOTH batchone and batchtwo, failing storage write on batchtwo
    const importTool = registeredTools.get('mcp_connector_import_json');
    assert.ok(importTool, 'mcp_connector_import_json must be registered');
    failSecondPut = true;
    const importRes = await importTool.execute({
      json: JSON.stringify({
        mcpServers: {
          batchone: { command: 'node', args: ['-e', 'new1'] },
          batchtwo: { command: 'node', args: ['-e', 'new2'] },
        },
      }),
    });
    failSecondPut = false;
    assert.equal(importRes.ok, false, 'batch import failing on second record put must fail and roll back');

    // Verify batchone kept its original config AND stayed dormant (disabled: true)
    const batchOneEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'batchone');
    assert.ok(batchOneEntry, 'batchone loader entry must exist after rollback');
    assert.equal(batchOneEntry.options.disabled, true, 'dormant original must remain disabled after rollback');
    assert.deepEqual(batchOneEntry.options.config.args, ['-e', 'orig'], 'dormant original config must be restored');
    assert.equal(activeTools.has('mcp__batchone__ping'), false);

    // Verify batchtwo restored original config and its idle TTL still fires cleanly
    const batchTwoEntry = [...loaderEntries.values()].find((e) => e.options?.config?.serverName === 'batchtwo');
    assert.deepEqual(batchTwoEntry?.options?.config?.args, ['-e', 'orig2']);
    assert.equal(activeTools.has('mcp__batchtwo__ping'), true);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(activeTools.has('mcp__batchtwo__ping'), false, 'active original batchtwo must resume idle TTL after rollback');

    await fork.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
