import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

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

const { DEFAULT_DOMAIN_GROUPS, DomainGroupService } = await import('../lib/domain-groups.js');
const { domainGroupsDocumentSchema } = await import('../lib/schema.js');
const { DomainGroupStore, ToolInjectionOverrideStore, defineConnectorDomain } = await import('../lib/stores.js');
const { ToolInjectionOverrideService } = await import('../lib/tool-injection-overrides.js');
const { StatusEventHub, observeStatusEvents } = await import('../lib/status-events.js');
const { createLazySpawnController } = await import('../lib/lazy-spawn.js');
const { createSessionToolInjectionController } = await import('../lib/session-injection.js');
const { createSessionToolGrantsController } = await import('../lib/session-tool-grants.js');
const { registerSlashMcp } = await import('../lib/slash-mcp.js');
const { apply, isEffectiveSubagentAgent } = await import('../lib/index.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function createInMemoryStorageDomain(initialConnections = [], initialTables = {}) {
  const tables = new Map();
  const tableFor = (name) => {
    if (!tables.has(name)) {
      const store = new Map();
      tables.set(name, {
        get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
        put: async (k, v) => { store.set(k, structuredClone(v)); },
        delete: async (k) => store.delete(k),
        entries: () => [...store.entries()].map(([k, v]) => [k, structuredClone(v)]),
      });
    }
    return tables.get(name);
  };
  const connTable = tableFor('connections');
  for (const rec of initialConnections) connTable.put(rec.key, rec);
  for (const [tableName, entries] of Object.entries(initialTables)) {
    const tbl = tableFor(tableName);
    for (const [k, v] of entries) tbl.put(k, v);
  }
  return {
    tables,
    open: async () => ({
      tables: { get: (name) => tableFor(name) },
      close: async () => {},
    }),
  };
}

function mockRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    writeHead(status, headers) {
      state.status = status;
      state.headers = headers ?? {};
    },
    end(chunk) {
      if (chunk) state.body += chunk.toString();
    },
  };
}

function createFullHarness({
  storageDomain,
  initialConnections = [],
  workspaces = [
    { id: 'ws_a', title: 'Project A', path: '/tmp/ws_a', sessionIds: ['sess_a'] },
    { id: 'ws_b', title: 'Project B', path: '/tmp/ws_b', sessionIds: ['sess_b'] },
  ],
  onProvision,
  onDisable,
  probeStdio,
  requestTimeoutMs = 3_000,
} = {}) {
  const sd = storageDomain ?? createInMemoryStorageDomain(initialConnections);
  const registeredRoutes = new Map();
  const registeredCommands = new Map();
  const loaderEntries = new Map();
  const cleanups = [];
  const toolSchemas = new Map();
  const modelTools = new Map();
  const hostServices = new Map();
  const listeners = new Map();
  const guards = [];
  const restrictions = new Map();

  const makeAgent = (id, cwd) => ({
    id,
    session: { id, header: { cwd } },
    ctx: {
      tools: {
        restrict({ deny }) {
          restrictions.set(id, [...deny]);
          return () => restrictions.delete(id);
        },
      },
    },
  });

  const agentA = makeAgent('sess_a', '/tmp/ws_a');
  const agentB = makeAgent('sess_b', '/tmp/ws_b');
  const agents = [agentA, agentB];

  const agentsSvc = {
    list: () => [...agents],
    get: (id) => agents.find((a) => a.id === id),
  };
  const toolsSvc = {
    register: (def) => { modelTools.set(def.name, def); return () => modelTools.delete(def.name); },
    definitions: () => [...modelTools.values(), ...toolSchemas.values()],
    schemas: () => [...toolSchemas.values()],
    guard: (fn) => {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx >= 0) guards.splice(idx, 1);
      };
    },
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
      if (!disabled) await onProvision?.(id, config, toolSchemas);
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
      if (nextDisabled) await onDisable?.(id, nextConfig, toolSchemas);
      else await onProvision?.(id, nextConfig, toolSchemas);
    },
    remove: async (id) => {
      loaderEntries.delete(id);
    },
  };
  const services = {
    agents: agentsSvc,
    tools: toolsSvc,
    loader: loaderSvc,
    commands: {
      register(def) {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    webServer: {
      register(route) {
        registeredRoutes.set(route.path, route);
        return () => registeredRoutes.delete(route.path);
      },
    },
    webStartup: { trustedHosts: ['127.0.0.1:3000'] },
    connection: { admit: () => ({ peer: { id: 'p1', principal: { kind: 'owner' } } }) },
    workspaceRegistry: {
      list: () => workspaces,
      get: (id) => workspaces.find((w) => String(w.id) === String(id)),
    },
    storageDomain: sd,
  };
  const ctx = {
    ...services,
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    reflect: { provide(name, service) { hostServices.set(name, service); return () => hostServices.delete(name); } },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name); },
    inject(deps, cb) {
      const scope = {
        effect: (fn) => ctx.effect(fn),
        on: () => () => {},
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
  const config = {
    catalogUrl: '',
    catalogTtlMs: 60_000,
    connectors: [],
    persistSecrets: true,
    // P2-13: apply() 不再依赖 NODE_TEST_CONTEXT；显式给临时存储路径，避免触碰真实 $DSH_HOME。
    __sessionToolGrantsPath: join(mkdtempSync(join(tmpdir(), 'mcp-grants-spec023-')), 'session-tool-grants.json'),
    entryPrefix: 'mcp',
    callbackTimeoutMs: 10_000,
    requestTimeoutMs,
    startupTimeoutMs: 3_000,
    refreshSkewMs: 60_000,
    refreshRetryBaseMs: 1_000,
    refreshRetryMaxMs: 5_000,
    openBrowser: false,
    account: 'default',
    showSidebarEntry: true,
    compactManagementTools: false,
    ...(probeStdio ? { __probeStdio: probeStdio } : {}),
    locale: 'zh-CN',
    frameAncestors: ['self'],
  };

  async function callWebApi(method, params = {}) {
    const route = registeredRoutes.get('/mcp-connector/api');
    assert.ok(route, '/mcp-connector/api must be registered');
    const req = Readable.from([Buffer.from(JSON.stringify({ method, params }), 'utf8')]);
    req.method = 'POST';
    req.url = '/mcp-connector/api';
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' };
    const res = mockRes();
    await route.handler(req, res);
    return JSON.parse(res.state.body);
  }

  async function getSlashCatalog(sessionId) {
    const route = registeredRoutes.get('/mcp-connector/slash-catalog');
    assert.ok(route, '/mcp-connector/slash-catalog must be registered');
    const req = { method: 'GET', url: `/mcp-connector/slash-catalog?sessionId=${encodeURIComponent(sessionId)}`, headers: {} };
    const res = mockRes();
    await route.handler(req, res);
    return { status: res.state.status, body: JSON.parse(res.state.body) };
  }

  function canCallTool(agent, name) {
    const denied = restrictions.get(agent.id) ?? [];
    if (denied.includes(name)) return { allowed: false, by: 'restrict' };
    for (const guard of guards) {
      const verdict = guard({ name, agent });
      if (verdict) return { allowed: false, by: 'guard', reason: verdict };
    }
    return { allowed: true };
  }

  return {
    storageDomain: sd,
    agentA,
    agentB,
    toolSchemas,
    modelTools,
    hostServices,
    listeners,
    restrictions,
    callWebApi,
    getSlashCatalog,
    canCallTool,
    command: (name) => registeredCommands.get(name),
    route: (path) => registeredRoutes.get(path),
    async start() {
      await apply(ctx, config);
    },
    dispose() {
      for (const fn of cleanups) fn();
    },
  };
}

test('T006: domain_groups seeds once, stays empty after deleting all groups across restarts, enforces zod validation, serialized writes, and expectedRevision', async () => {
  const sd = createInMemoryStorageDomain();
  const domain = await sd.open(defineConnectorDomain());
  assert.ok(domain.tables.get('domain_groups'), 'domain_groups table must be defined');
  assert.ok(domain.tables.get('tool_injection_overrides'), 'tool_injection_overrides table must be defined');

  const store = new DomainGroupStore(domain);
  const svc1 = new DomainGroupService(store);
  const seeded = await svc1.load();
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.revision, 1);
  assert.equal(seeded.groups.length, DEFAULT_DOMAIN_GROUPS.length);

  // Zod validation rejections
  await assert.rejects(() => svc1.saveGroup({ alias: 'tmdb', label: 'NoAt', servers: ['tmdb'] }), /必须以 @ 开头/);
  await assert.rejects(() => svc1.saveGroup({ alias: '@', label: 'OnlyAt', servers: ['tmdb'] }), /领域组校验失败/);
  await assert.rejects(() => svc1.saveGroup({ alias: '@drop', label: 'Drop', servers: ['tmdb'] }), /@drop/);
  await assert.rejects(() => svc1.saveGroup({ alias: '@DROP', label: 'DropUpper', servers: ['tmdb'] }), /@drop/);
  await assert.rejects(() => svc1.saveGroup({ alias: '@bad', label: 'BadDropMember', servers: ['drop'] }), /drop/);
  await assert.rejects(() => svc1.saveGroup({ alias: '@bad', label: 'NestedAlias', servers: ['@影视'] }), /嵌套别名/);

  // Case-insensitive uniqueness on alias
  await svc1.saveGroup({ alias: '@Custom', label: 'Custom', servers: ['srv1'] });
  await assert.rejects(() => svc1.saveGroup({ alias: '@custom', label: 'Dup', servers: ['srv2'] }), /已存在/);

  // Direct schema rejects case-insensitive duplicate alias and >50 groups
  assert.equal(domainGroupsDocumentSchema.safeParse({
    key: 'active',
    version: 1,
    seeded: true,
    revision: 1,
    updatedAt: 1,
    groups: [
      { alias: '@Alpha', label: 'A', servers: [] },
      { alias: '@alpha', label: 'B', servers: [] },
    ],
  }).success, false);
  assert.equal(domainGroupsDocumentSchema.safeParse({
    key: 'active',
    version: 1,
    seeded: true,
    revision: 1,
    updatedAt: 1,
    groups: Array.from({ length: 51 }, (_, i) => ({ alias: `@g${i}`, label: `G${i}`, servers: [] })),
  }).success, false);

  // Optimistic revision conflict
  const currentRev = svc1.snapshot().revision;
  await assert.rejects(
    () => svc1.saveGroup({ alias: '@newgrp', label: 'New', servers: ['s1'] }, { expectedRevision: currentRev - 1 }),
    /revision=/,
  );

  // Serialized write queue handles concurrent saves without losing any group
  const baseCount = svc1.list().length;
  await Promise.all([
    svc1.saveGroup({ alias: '@c1', label: 'C1', servers: ['s1'] }),
    svc1.saveGroup({ alias: '@c2', label: 'C2', servers: ['s2'] }),
  ]);
  assert.equal(svc1.list().length, baseCount + 2);

  // Delete ALL groups -> seeded stays true, groups becomes []
  for (const g of svc1.list()) {
    await svc1.deleteGroup({ alias: g.alias });
  }
  const afterDeleteAll = svc1.snapshot();
  assert.equal(afterDeleteAll.seeded, true);
  assert.deepEqual(afterDeleteAll.groups, []);

  // Restart with fresh DomainGroupService on same store: NEVER resurrects defaults!
  const svc2 = new DomainGroupService(store);
  const reloaded = await svc2.load();
  assert.equal(reloaded.seeded, true);
  assert.deepEqual(reloaded.groups, []);
});

test('T006: StatusEventHub.publish does not throw for domain group and tool always events via observeStatusEvents', async () => {
  const hub = new StatusEventHub();
  const received = [];
  const fakeRes = {
    writeHead() {},
    flushHeaders() {},
    write(chunk) { received.push(chunk.toString()); },
    on() {},
    end() {},
  };
  const fakeReq = { on() {} };
  hub.subscribe(fakeReq, fakeRes);

  const wrapped = observeStatusEvents({
    async saveDomainGroup() { return { ok: true }; },
    async deleteDomainGroup() { return { ok: true }; },
    async setToolAlways() { return { ok: true }; },
  }, hub);

  await assert.doesNotReject(() => wrapped.saveDomainGroup());
  await assert.doesNotReject(() => wrapped.deleteDomainGroup());
  await assert.doesNotReject(() => wrapped.setToolAlways());

  const statusPayloads = received
    .filter((chunk) => chunk.startsWith('event: status\n'))
    .map((chunk) => JSON.parse(chunk.split('\ndata: ')[1]));
  assert.deepEqual(statusPayloads.map((p) => p.type), ['catalog', 'catalog', 'tools']);
  hub.dispose();
});

test('T006: slash-catalog returns authoritative workspaceId, full scope, dynamic domainGroups (including empty after delete)', async () => {
  const now = Date.now();
  const records = [
    {
      key: 'json-tmdb',
      connectorId: '__json__',
      kind: 'json',
      name: 'TMDB',
      serverName: 'tmdb',
      transport: 'stdio',
      command: 'node',
      args: ['mock.js'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'session',
      createdAt: now,
      updatedAt: now,
    },
    {
      key: 'json-repomix',
      connectorId: '__json__',
      kind: 'json',
      name: 'Repomix',
      serverName: 'repomix',
      transport: 'stdio',
      command: 'node',
      args: ['mock2.js'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: now,
      updatedAt: now,
    },
  ];
  const scopeDoc = {
    key: 'active',
    version: 1,
    revision: 1,
    updatedAt: now,
    bindings: [
      { connectionKey: 'json-tmdb', global: false, projects: ['ws_a'] },
    ],
    history: [],
  };
  const sd = createInMemoryStorageDomain(records, {
    connection_scopes: [['active', scopeDoc]],
  });

  const h = createFullHarness({
    storageDomain: sd,
    onProvision: async (id, _cfg, schemas) => {
      if (id === 'mcp-json-repomix') {
        schemas.set('mcp__repomix__pack', { name: 'mcp__repomix__pack' });
      }
    },
  });
  await h.start();
  try {
    // 1. Agent A (ws_a) sees both tmdb (project ws_a) and repomix (global), with top-level workspaceId='ws_a'
    const catA = await h.getSlashCatalog('sess_a');
    assert.equal(catA.status, 200);
    assert.equal(catA.body.workspaceId, 'ws_a');
    assert.equal(catA.body.groups.length, 5);
    const tmdbA = catA.body.servers.find((s) => s.connectionKey === 'json-tmdb');
    assert.deepEqual(tmdbA.domainGroups, ['@影视']);
    assert.deepEqual(tmdbA.scope, { global: false, projects: ['ws_a'], label: '项目：Project A' });

    // Agent B (ws_b) does NOT see project-scoped tmdb, and sees workspaceId='ws_b'
    const catB = await h.getSlashCatalog('sess_b');
    assert.equal(catB.body.workspaceId, 'ws_b');
    assert.equal(catB.body.servers.some((s) => s.connectionKey === 'json-tmdb'), false);

    // 2. Delete all domain groups via web API -> slash-catalog dynamically returns [] without fallback
    const listRes = await h.callWebApi('listDomainGroups');
    assert.equal(listRes.ok, true);
    let rev = listRes.detail.revision;
    for (const grp of listRes.detail.groups) {
      const del = await h.callWebApi('deleteDomainGroup', { alias: grp.alias, expectedRevision: rev });
      assert.equal(del.ok, true);
      rev = del.detail.revision;
    }

    const catAfterDelete = await h.getSlashCatalog('sess_a');
    assert.deepEqual(catAfterDelete.body.groups, []);
    assert.deepEqual(catAfterDelete.body.servers.find((s) => s.connectionKey === 'json-tmdb').domainGroups, []);

    // Add a custom group via web API -> immediately reflected in slash-catalog
    const saveRes = await h.callWebApi('saveDomainGroup', {
      alias: '@电影',
      label: '电影工具',
      servers: ['tmdb'],
      expectedRevision: rev,
    });
    assert.equal(saveRes.ok, true);
    const catAfterSave = await h.getSlashCatalog('sess_a');
    assert.deepEqual(catAfterSave.body.servers.find((s) => s.connectionKey === 'json-tmdb').domainGroups, ['@电影']);

    // Unregistered workspace agent -> workspaceId: null
    const catNull = await new Promise((resolve) => {
      const reg = [];
      const fakeCtx = {
        tools: { definitions: () => [] },
        on: () => () => {},
        inject(deps, cb) {
          const scope = {
            effect: (fn) => fn(),
            on: () => () => {},
            agents: { list: () => [{ id: 'orphan', session: { id: 'orphan', header: {} } }], get: () => undefined },
            commands: { register: () => () => {} },
            webServer: { register: (r) => { reg.push(r); return () => {}; } },
            connection: { admit: () => ({ peer: { id: 'o', principal: { kind: 'owner' } } }) },
          };
          cb(scope);
          return () => {};
        },
      };
      registerSlashMcp(fakeCtx, {
        getRecords: () => [],
        sessionInjection: { status: () => ({ active: [], activeCount: 0, revision: 0 }) },
        workspaceIdForAgent: () => undefined,
      });
      const route = reg.find((r) => r.path === '/mcp-connector/slash-catalog');
      const res = mockRes();
      route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=orphan' }, res).then(() => {
        resolve(JSON.parse(res.state.body));
      });
    });
    assert.equal(catNull.workspaceId, null);
  } finally {
    h.dispose();
  }
});

test('T009: 4-point single-tool always-on integration with lazy-spawn startup/keepalive, guard/restrict, governance deny-first, and scope isolation-first', async () => {
  const now = Date.now();
  const records = [
    {
      key: 'json-tmdb',
      connectorId: '__json__',
      kind: 'json',
      name: 'TMDB',
      serverName: 'tmdb',
      transport: 'stdio',
      command: 'node',
      args: ['mock-tmdb.js'],
      env: {},
      cwd: '',
      headers: {},
      enabled: true,
      injectionMode: 'session',
      createdAt: now,
      updatedAt: now,
    },
  ];
  const initialOverridesDoc = {
    key: 'active',
    version: 1,
    revision: 1,
    updatedAt: now,
    overrides: [
      { connectionKey: 'json-tmdb', publicName: 'mcp__tmdb__search', mode: 'always', updatedAt: now },
    ],
  };
  const initialScopeDoc = {
    key: 'active',
    version: 1,
    revision: 1,
    updatedAt: now,
    bindings: [
      { connectionKey: 'json-tmdb', global: false, projects: ['ws_a'] },
    ],
    history: [],
  };
  const sd = createInMemoryStorageDomain(records, {
    tool_injection_overrides: [['active', initialOverridesDoc]],
    connection_scopes: [['active', initialScopeDoc]],
  });

  const provisionedIds = [];
  const disabledIds = [];
  const h = createFullHarness({
    storageDomain: sd,
    onProvision: async (id, _cfg, schemas) => {
      provisionedIds.push(id);
      schemas.set('mcp__tmdb__search', { name: 'mcp__tmdb__search' });
      schemas.set('mcp__tmdb__detail', { name: 'mcp__tmdb__detail' });
    },
    onDisable: async (id, _cfg, schemas) => {
      disabledIds.push(id);
      schemas.delete('mcp__tmdb__search');
      schemas.delete('mcp__tmdb__detail');
    },
  });

  await h.start();
  try {
    // Point 3: startup pre-spawned json-tmdb despite injectionMode === 'session' because mcp__tmdb__search has always override!
    assert.deepEqual(provisionedIds, ['mcp-json-tmdb']);

    // Point 1 & 2: In ws_a (agentA), mcp__tmdb__search is allowed by BOTH restrict & guard without /mcp or session grant;
    // sibling tool mcp__tmdb__detail remains hidden & guard-blocked!
    assert.deepEqual(h.canCallTool(h.agentA, 'mcp__tmdb__search'), { allowed: true });
    assert.equal(h.canCallTool(h.agentA, 'mcp__tmdb__detail').allowed, false);

    // Scope isolation-first: In ws_b (agentB), mcp__tmdb__search MUST stay denied!
    assert.equal(h.canCallTool(h.agentB, 'mcp__tmdb__search').allowed, false);

    // Point 4: slash-catalog exposes alwaysOverride: true & status: 'always_tool' for mcp__tmdb__search
    const cat1 = await h.getSlashCatalog('sess_a');
    const tmdb1 = cat1.body.servers.find((s) => s.connectionKey === 'json-tmdb');
    assert.equal(tmdb1.activeToolCount, 1);
    assert.equal(tmdb1.totalToolCount, 2);
    assert.deepEqual(tmdb1.tools.find((t) => t.publicName === 'mcp__tmdb__search'), {
      publicName: 'mcp__tmdb__search',
      toolName: 'search',
      status: 'always_tool',
      alwaysOverride: true,
    });
    assert.deepEqual(tmdb1.tools.find((t) => t.publicName === 'mcp__tmdb__detail'), {
      publicName: 'mcp__tmdb__detail',
      toolName: 'detail',
      status: 'enableable',
    });

    // Governance deny-first: denying mcp__tmdb__search via applyPolicy blocks it even with alwaysOverride!
    const prevPol = await h.callWebApi('previewPolicy', {
      scope: 'tool',
      effect: 'deny',
      connectorId: '__json__',
      serverName: 'tmdb',
      toolName: 'search',
      publicName: 'mcp__tmdb__search',
    });
    const appPol = await h.callWebApi('applyPolicy', {
      scope: 'tool',
      effect: 'deny',
      connectorId: '__json__',
      serverName: 'tmdb',
      toolName: 'search',
      publicName: 'mcp__tmdb__search',
      expectedRevision: prevPol.detail.baseRevision,
    });
    assert.equal(appPol.ok, true);
    assert.equal(h.canCallTool(h.agentA, 'mcp__tmdb__search').allowed, false);

    // Rollback governance -> mcp__tmdb__search becomes allowed again
    const rbPol = await h.callWebApi('rollbackPolicy', {
      rollbackRevision: appPol.detail.rollbackRevision,
      expectedRevision: appPol.detail.revision,
    });
    assert.equal(rbPol.ok, true);
    assert.deepEqual(h.canCallTool(h.agentA, 'mcp__tmdb__search'), { allowed: true });

    // API setToolAlways({ always: false }) clears override and updates guard/restrict & slash-catalog
    const clearRes = await h.callWebApi('setToolAlways', {
      connectionKey: 'json-tmdb',
      publicName: 'mcp__tmdb__search',
      always: false,
    });
    assert.equal(clearRes.ok, true);
    assert.equal(h.canCallTool(h.agentA, 'mcp__tmdb__search').allowed, false);
    const cat2 = await h.getSlashCatalog('sess_a');
    assert.deepEqual(
      cat2.body.servers[0].tools.find((t) => t.publicName === 'mcp__tmdb__search'),
      { publicName: 'mcp__tmdb__search', toolName: 'search', status: 'enableable' },
    );

    // API setToolAlways({ always: true }) re-enables override
    const setRes = await h.callWebApi('setToolAlways', {
      connectionKey: 'json-tmdb',
      publicName: 'mcp__tmdb__detail',
      always: true,
    });
    assert.equal(setRes.ok, true);
    assert.deepEqual(h.canCallTool(h.agentA, 'mcp__tmdb__detail'), { allowed: true });
    assert.equal(h.canCallTool(h.agentA, 'mcp__tmdb__search').allowed, false);

    // Verify persistence in storageDomain across restart
    h.dispose();
    const h2 = createFullHarness({
      storageDomain: sd,
      onProvision: async (id, _cfg, schemas) => {
        schemas.set('mcp__tmdb__search', { name: 'mcp__tmdb__search' });
        schemas.set('mcp__tmdb__detail', { name: 'mcp__tmdb__detail' });
      },
    });
    await h2.start();
    try {
      assert.deepEqual(h2.canCallTool(h2.agentA, 'mcp__tmdb__detail'), { allowed: true });
      assert.equal(h2.canCallTool(h2.agentA, 'mcp__tmdb__search').allowed, false);
    } finally {
      h2.dispose();
    }
  } finally {
    h.dispose();
  }
});

test('T009: lazy-spawn keeps session connection with always-on tool override alive past idleGraceMs even with 0 active agents', async () => {
  const rec = { key: 'k-tmdb', serverName: 'tmdb', injectionMode: 'session', enabled: true };
  let hasOverride = true;
  const toolNames = new Set(['mcp__tmdb__search']);
  const disabledCalls = [];

  const ctx = {
    tools: { definitions: () => [...toolNames].map((name) => ({ name })) },
    inject(_deps, cb) {
      cb({
        effect: (fn) => fn(),
        agents: { list: () => [] },
      });
      return () => {};
    },
  };

  const controller = createLazySpawnController(ctx, {
    provision: async () => {},
    disable: async (record) => { disabledCalls.push(record.key); },
    hasAlwaysToolOverride: (record) => hasOverride && record?.key === 'k-tmdb',
    idleGraceMs: 25,
    pollIntervalMs: 10,
  });

  assert.equal(controller.shouldProvisionAtStartup(rec), true);
  const keepalive = await controller.releaseIfIdle(rec);
  assert.deepEqual(keepalive, { released: false, refCount: 1 });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(disabledCalls, []);

  // Once override is removed, idle teardown releases cleanly
  hasOverride = false;
  const released = await controller.releaseIfIdle(rec);
  assert.equal(released.scheduled, true);
  assert.equal(released.refCount, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(disabledCalls, ['k-tmdb']);
  controller.dispose();
});

test('T009: session-injection and session-tool-grants direct guards allow overridden tools while honoring governance deny-first and scope isolation', () => {
  const records = [
    { key: 'k-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
  ];
  const toolNames = ['mcp__tmdb__search', 'mcp__tmdb__detail', 'mcp__tmdb__denied'];
  const guards = [];
  const restrictions = new Map();
  const agentA = { id: 'a1', ws: 'ws_a', ctx: { tools: { restrict: ({ deny }) => { restrictions.set('a1', deny); return () => {}; } } } };
  const agentB = { id: 'b1', ws: 'ws_b', ctx: { tools: { restrict: ({ deny }) => { restrictions.set('b1', deny); return () => {}; } } } };

  const ctx = {
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard: (fn) => { guards.push(fn); return () => {}; },
      restrict: () => () => {},
    },
  };

  const opts = {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent?.ws,
    isRecordVisible: (_record, agent) => agent?.ws === 'ws_a',
    isToolAllowed: (name) => name !== 'mcp__tmdb__denied',
    isToolAlwaysOn: (name) => name === 'mcp__tmdb__search' || name === 'mcp__tmdb__denied',
  };

  const si = createSessionToolInjectionController(ctx, opts);
  const stg = createSessionToolGrantsController(ctx, { ...opts, manageRestriction: true });
  const agentCtx = { agents: { list: () => [agentA, agentB] }, on: () => () => {} };
  si.mountAgents(agentCtx);
  stg.mountAgents(agentCtx);

  // Guard 0 (session-injection) & Guard 1 (session-tool-grants)
  assert.equal(guards.length, 2);
  for (const guard of guards) {
    // Allowed in ws_a for mcp__tmdb__search
    assert.equal(guard({ name: 'mcp__tmdb__search', agent: agentA }), undefined);
    // Denied in ws_a for non-overridden mcp__tmdb__detail
    assert.ok(guard({ name: 'mcp__tmdb__detail', agent: agentA }));
    // Governance deny-first blocks mcp__tmdb__denied even though isToolAlwaysOn is true
    assert.ok(guard({ name: 'mcp__tmdb__denied', agent: agentA }));
    // Scope isolation-first blocks mcp__tmdb__search in ws_b
    assert.ok(guard({ name: 'mcp__tmdb__search', agent: agentB }));
  }

  // Visibility restriction also keeps mcp__tmdb__search visible in ws_a, hidden in ws_b, and mcp__tmdb__denied hidden
  assert.equal(restrictions.get('a1').includes('mcp__tmdb__search'), false);
  assert.equal(restrictions.get('a1').includes('mcp__tmdb__detail'), true);
  assert.equal(restrictions.get('a1').includes('mcp__tmdb__denied'), true);
  assert.equal(restrictions.get('b1').includes('mcp__tmdb__search'), true);

  si.dispose();
  stg.dispose();
});

test('T007: Admin UI ui/index.html contains quick filters, unified terminology, @domain group management, and single-tool always toggle', () => {
  const uiHtml = readFileSync(join(ROOT, 'ui/index.html'), 'utf8');
  assert.match(uiHtml, /自动注入/);
  assert.match(uiHtml, /指令触发/);
  assert.match(uiHtml, /当前项目/);
  assert.match(uiHtml, /setInstalledFilter/);
  assert.match(uiHtml, /@领域组/);
  assert.match(uiHtml, /listDomainGroups/);
  assert.match(uiHtml, /saveDomainGroup/);
  assert.match(uiHtml, /deleteDomainGroup/);
  assert.match(uiHtml, /batchGroupInjectionMode/);
  assert.match(uiHtml, /setToolAlways/);
  assert.match(uiHtml, /data-tool-always/);
  assert.doesNotMatch(uiHtml, /<option value="session"[^>]*>.*实验/);
});

test('subagent inherits parent session-injection activation while fork and cross-workspace remain isolated', async () => {
  const records = [
    { key: 'k-wiki', serverName: 'wiki-local', name: 'wiki-local', injectionMode: 'session', enabled: true },
  ];
  const toolNames = ['mcp__wiki-local__wiki_search', 'mcp__wiki-local__wiki_write_page'];
  const guards = [];
  const restrictions = new Map();
  const makeTestAgent = (id, ws, extra = {}) => ({
    id,
    ws,
    ...extra,
    ctx: {
      tools: {
        restrict: ({ deny }) => {
          restrictions.set(id, deny);
          return () => {
            restrictions.delete(id);
          };
        },
      },
    },
  });

  const parent = makeTestAgent('sess_parent', 'ws_research');
  const subagent = makeTestAgent('sub_1', 'ws_research', { isSubagent: true, parentAgent: parent });
  const subWrongWs = makeTestAgent('sub_wrong', 'ws_other', { isSubagent: true, parentAgent: parent });
  const fork = makeTestAgent('sess_fork', 'ws_research', { isFork: true, parentAgent: parent });

  const ctx = {
    tools: {
      definitions: () => toolNames.map((name) => ({ name })),
      guard: (fn) => { guards.push(fn); return () => {}; },
      restrict: () => () => {},
    },
  };

  const si = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent?.ws,
    parentAgentFor: (agent) => (agent?.isSubagent && !agent?.isFork ? agent.parentAgent ?? null : null),
    isRecordVisible: (_record, agent) => agent?.ws === 'ws_research',
    isToolAllowed: (name) => name !== 'mcp__wiki-local__wiki_write_page',
  });
  const agents = [parent, subagent, subWrongWs, fork];
  si.mountAgents({ agents: { list: () => agents }, on: () => () => {} });

  // Before parent activation, subagent cannot call wiki_search
  assert.ok(guards[0]({ name: 'mcp__wiki-local__wiki_search', agent: subagent }));
  assert.equal(restrictions.get('sub_1').includes('mcp__wiki-local__wiki_search'), true);

  // Activate wiki_search on parent
  const rev = si.status(parent).revision;
  si.activate(parent, {
    connectionKey: 'k-wiki',
    publicNames: ['mcp__wiki-local__wiki_search'],
    confirmed: true,
    expectedRevision: rev,
  });

  // Same-workspace subagent inherits allowed tool; governance-denied tool stays blocked; fork and wrong-ws remain denied
  assert.equal(guards[0]({ name: 'mcp__wiki-local__wiki_search', agent: subagent }), undefined);
  assert.equal(restrictions.get('sub_1')?.includes('mcp__wiki-local__wiki_search') ?? false, false);
  assert.ok(guards[0]({ name: 'mcp__wiki-local__wiki_write_page', agent: subagent }));
  assert.ok(guards[0]({ name: 'mcp__wiki-local__wiki_search', agent: subWrongWs }));
  assert.ok(guards[0]({ name: 'mcp__wiki-local__wiki_search', agent: fork }));
  assert.equal(si.hasActiveForConnection(subagent, 'k-wiki'), true);
  assert.equal(si.hasActiveForConnection(subWrongWs, 'k-wiki'), false);
  assert.equal(si.hasActiveForConnection(fork, 'k-wiki'), false);

  si.dispose();
});

test('isEffectiveSubagentAgent recognizes subagents carrying parentSession while rejecting pure forks', () => {
  const realSubagent = {
    id: 'sub_real',
    session: {
      id: 'sub_real',
      header: {
        origin: 'subagent',
        parentSession: 'sess_parent',
        delegationDepth: 1,
      },
    },
  };
  const pureFork = {
    id: 'sess_fork',
    session: {
      id: 'sess_fork',
      header: {
        parentSession: 'sess_parent',
      },
    },
  };
  const explicitForkWithOrigin = {
    id: 'sess_fork2',
    isFork: true,
    session: {
      id: 'sess_fork2',
      header: {
        origin: 'subagent',
        parentSession: 'sess_parent',
        isFork: true,
      },
    },
  };

  assert.equal(isEffectiveSubagentAgent(realSubagent), true);
  assert.equal(isEffectiveSubagentAgent(pureFork), false);
  assert.equal(isEffectiveSubagentAgent(explicitForkWithOrigin), false);
});


test('T4: cold preview, late commit, warm and the frozen-step boundary use the exact target', async () => {
  const connectionKey = 'cold', publicName = 'mcp__film-studio__script_stats';
  const record = {
    key: connectionKey, connectorId: '__json__', kind: 'json', name: 'Film', serverName: 'film-studio',
    transport: 'stdio', command: 'node', args: ['fixture'], enabled: true, injectionMode: 'session',
    createdAt: 1, updatedAt: 1,
  };
  const storageDomain = createInMemoryStorageDomain([record], {
    connection_scopes: [['active', { key: 'active', version: 1, revision: 1, updatedAt: 1,
      bindings: [{ connectionKey, global: false, projects: ['ws_a'] }], history: [] }]],
  });
  const tools = [{ name: 'script_stats', inputSchema: { type: 'object' } }];
  let probeList = tools, provisions = 0, nativeCalls = 0, failProvision = false, failProbe = false;
  const h = createFullHarness({
    storageDomain,
    onProvision(_id, _config, definitions) {
      provisions++;
      if (failProvision) throw new Error('sensitive provision failure');
      for (const tool of tools) {
        const name = `mcp__film-studio__${tool.name}`;
        definitions.set(name, { name, execute() { ++nativeCalls; } });
      }
    },
    onDisable(_id, _config, definitions) { definitions.clear(); },
    probeStdio: async () => {
      if (failProbe) throw new Error('sensitive probe failure');
      return { ok: true, initialized: true, tools: probeList, toolCount: probeList.length };
    },
  });
  await h.start();
  try {
    const target = { connectionKey, publicName };
    const request = { connectionKey, publicNames: [publicName] };
    const warm = h.modelTools.get('mcp_connector_warm');
    const session = h.modelTools.get('mcp_connector_session_tools');
    const run = (action, more = {}, agent = h.agentA) => session.execute({ action, ...request, ...more }, { agent });
    assert.equal((await warm.execute(target, {})).code, 'SCOPE_DENIED');
    assert.equal((await warm.execute(target, { agent: h.agentB })).code, 'SCOPE_DENIED');
    assert.equal((await warm.execute(target, { agent: h.agentA })).code, 'ACTIVATION_REQUIRED');
    assert.equal((await run('preview-activate')).code, 'CATALOG_MISSING');
    assert.equal((await run('activate', { confirmed: false, expectedRevision: 0 })).code, 'ACTIVATION_REQUIRED');
    assert.equal(provisions, 0);
    const refreshed = await run('refresh-catalog');
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    assert.equal(refreshed.detail.complete, true);
    assert.match(refreshed.detail.toolsListHash, /^[0-9a-f]{64}$/);
    assert.ok(refreshed.detail.lastVerifiedAt > 0);
    const cacheTable = storageDomain.tables.get('tool_catalog');
    const receipt = await cacheTable.get(connectionKey);
    const beforePreview = provisions;
    const preview = await run('preview-activate');
    assert.equal(preview.detail.baseRevision, 0);
    assert.equal(preview.detail.stale, false);
    assert.equal(provisions, beforePreview);
    assert.equal((await run('activate', { confirmed: true, expectedRevision: 1 })).code, 'REVISION_CONFLICT');
    assert.equal(provisions, beforePreview);
    failProbe = true;
    const refreshFailed = await run('refresh-catalog');
    assert.equal(refreshFailed.code, 'PROVISION_FAILED');
    assert.doesNotMatch(JSON.stringify(refreshFailed), /sensitive/);
    assert.equal(provisions, beforePreview);
    failProbe = false;
    assert.equal((await run('preview-activate')).detail.stale, true);
    assert.deepEqual(await cacheTable.get(connectionKey), receipt);
    failProvision = true;
    const failed = await run('activate', { confirmed: true, expectedRevision: 0 });
    assert.equal(failed.code, 'PROVISION_FAILED');
    assert.doesNotMatch(JSON.stringify(failed), /sensitive/);
    assert.equal((await run('status')).detail.revision, 0);
    assert.deepEqual(await cacheTable.get(connectionKey), receipt);
    failProvision = false;
    h.toolSchemas.clear();
    const frozenStep = Object.fromEntries([...h.modelTools, ...[...h.toolSchemas].filter(([name]) => h.canCallTool(h.agentA, name).allowed)]);
    const previousProvisions = provisions;
    const decisions = await Promise.all([0, 1].map(() => run('activate', { confirmed: true, expectedRevision: 0 })));
    assert.equal(decisions.filter((result) => result.ok).length, 1, JSON.stringify(decisions));
    assert.equal(decisions.filter((result) => result.code === 'REVISION_CONFLICT').length, 1);
    assert.equal(provisions, previousProvisions + 1);
    assert.deepEqual(await frozenStep.mcp_connector_warm.execute(target, { agent: h.agentA }), { ready: true, nextInferenceBoundary: true });
    assert.equal(provisions, previousProvisions + 1, 'warm reuses the current native reference proof');
    assert.equal(typeof frozenStep[publicName], 'undefined');
    assert.equal(nativeCalls, 0);
    const nextStep = Object.fromEntries([...h.toolSchemas].filter(([name]) => h.canCallTool(h.agentA, name).allowed));
    assert.equal(typeof nextStep[publicName].execute, 'function');
    nextStep[publicName].execute();
    assert.equal(nativeCalls, 1);
    assert.equal((await run('status')).detail.revision, 1);
    probeList = [{ name: 'different' }];
    assert.equal((await run('refresh-catalog')).ok, true);
    assert.equal((await run('status')).detail.activeCount, 1);
    assert.deepEqual(await warm.execute(target, { agent: h.agentA }), { ready: true, nextInferenceBoundary: true });
    assert.equal(provisions, previousProvisions + 1);
    h.toolSchemas.clear();
    assert.equal((await run('status')).detail.activeCount, 0);
    const deleted = await warm.execute(target, { agent: h.agentA });
    assert.equal(deleted.code, 'ACTIVATION_REQUIRED', JSON.stringify(deleted));
    assert.equal(provisions, previousProvisions + 1);
    assert.equal(nativeCalls, 1);
  } finally { h.dispose(); }
});


test('T4: two native calls, including a tokenless cancellation, settle lifecycle leases exactly once', async () => {
  const connectionKey = 'call-fixture', publicName = 'mcp__call-fixture__read';
  const record = {
    key: connectionKey, connectorId: '__json__', kind: 'json', name: 'Calls', serverName: 'call-fixture',
    transport: 'stdio', command: 'node', args: ['fixture'], enabled: true, injectionMode: 'session',
    createdAt: 1, updatedAt: 1,
  };
  const h = createFullHarness({ initialConnections: [record] });
  await h.start();
  try {
    const lifecycle = h.hostServices.get('mcpConnectorCallLifecycle');
    const wrap = h.listeners.get('tools/execute');
    const calls = [];
    const unsub = lifecycle.subscribeLifecycle((key, snapshot) => {
      assert.equal(key, connectionKey);
      calls.push(snapshot.inFlightCalls);
    });
    const started = lifecycle.getCallLifecycle(connectionKey);
    const released = lifecycle.runConnectionTransition(connectionKey, () => {
      assert.equal(lifecycle.beginCall(connectionKey, started), null);
    });
    await released;
    const barrier = Promise.withResolvers();
    const first = wrap({ name: publicName, token: Symbol('call'), agent: h.agentA }, async () => {
      await barrier.promise;
      throw new Error('native failure');
    });
    const cancel = new AbortController();
    const second = wrap({ name: publicName, signal: cancel.signal, agent: h.agentB }, async () => {
      await new Promise((resolve) => cancel.signal.addEventListener('abort', resolve, { once: true }));
      return { isError: true };
    });
    assert.equal(lifecycle.getCallLifecycle(connectionKey).inFlightCalls, 2);
    cancel.abort();
    await second;
    assert.equal(lifecycle.getCallLifecycle(connectionKey).inFlightCalls, 1);
    barrier.resolve();
    await assert.rejects(first, /native failure/);
    const ended = lifecycle.getCallLifecycle(connectionKey);
    assert.equal(ended.inFlightCalls, 0);
    assert.ok(ended.lastCallEndedAtMonotonic >= ended.lastCallStartedAtMonotonic);
    assert.deepEqual(calls, [1, 2, 1, 0]);
    const lease = lifecycle.beginCall(connectionKey, ended);
    assert.ok(lease);
    h.dispose();
    assert.equal(lifecycle.beginCall(connectionKey, ended), null);
    assert.equal(lifecycle.endCall(lease, 'cancelled'), true);
    assert.equal(lifecycle.endCall(lease, 'cancelled'), false);
    assert.equal(lifecycle.getCallLifecycle(connectionKey).inFlightCalls, 0);
    unsub();
  } finally { if (h.hostServices.has('mcpConnectorCallLifecycle')) h.dispose(); }
});

test('T4: partial multi-target activate failure reclaims unverified dormant session connection', async () => {
  const connectionKey = 'partial-cold';
  const okToolName = 'mcp__partial-srv__ok';
  const missingToolName = 'mcp__partial-srv__missing';
  const record = {
    key: connectionKey, connectorId: '__json__', kind: 'json', name: 'Partial', serverName: 'partial-srv',
    transport: 'stdio', command: 'node', args: ['fixture'], enabled: true, injectionMode: 'session',
    createdAt: 1, updatedAt: 1,
  };
  const storageDomain = createInMemoryStorageDomain([record], {
    connection_scopes: [['active', { key: 'active', version: 1, revision: 1, updatedAt: 1,
      bindings: [{ connectionKey, global: false, projects: ['ws_a'] }], history: [] }]],
  });
  let disables = 0;
  const h = createFullHarness({
    storageDomain,
    requestTimeoutMs: 50,
    onProvision(_id, _config, definitions) {
      definitions.set(okToolName, { name: okToolName, execute() {} });
    },
    onDisable(_id, _config, definitions) {
      disables += 1;
      definitions.clear();
    },
    probeStdio: async () => ({
      ok: true,
      initialized: true,
      tools: [
        { name: 'ok', inputSchema: { type: 'object' } },
        { name: 'missing', inputSchema: { type: 'object' } },
      ],
      toolCount: 2,
    }),
  });
  await h.start();
  try {
    const session = h.modelTools.get('mcp_connector_session_tools');
    const run = (action, more = {}) => session.execute({
      action,
      connectionKey,
      publicNames: [okToolName, missingToolName],
      ...more,
    }, { agent: h.agentA });
    const refreshed = await run('refresh-catalog');
    assert.equal(refreshed.ok, true);
    const disablesBefore = disables;

    const actRes = await run('activate', { confirmed: true, expectedRevision: 0 });
    assert.equal(actRes.ok, false);
    assert.equal(actRes.code, 'PROVISION_TIMEOUT');
    assert.equal((await run('status')).detail.activeCount, 0);
    assert.ok(disables > disablesBefore, 'partial multi-target activate failure must disable unverified dormant session connection');
    assert.equal(h.toolSchemas.size, 0);
  } finally { h.dispose(); }
});

test('T4: failed activate batch does not disable shared connection before concurrent activate batch commits or aborts', async () => {
  const connectionKey = 'overlap-cold';
  const earlyToolName = 'mcp__overlap-srv__early';
  const missingToolName = 'mcp__overlap-srv__missing';
  const lateToolName = 'mcp__overlap-srv__late';
  const record = {
    key: connectionKey, connectorId: '__json__', kind: 'json', name: 'Overlap', serverName: 'overlap-srv',
    transport: 'stdio', command: 'node', args: ['fixture'], enabled: true, injectionMode: 'session',
    createdAt: 1, updatedAt: 1,
  };
  const storageDomain = createInMemoryStorageDomain([record], {
    connection_scopes: [['active', { key: 'active', version: 1, revision: 1, updatedAt: 1,
      bindings: [{ connectionKey, global: false, projects: ['ws_a'] }], history: [] }]],
  });
  let disables = 0;
  let hostDefs = null;
  const h = createFullHarness({
    storageDomain,
    requestTimeoutMs: 350,
    onProvision(_id, _config, definitions) {
      hostDefs = definitions;
      definitions.set(earlyToolName, { name: earlyToolName, execute() {} });
    },
    onDisable(_id, _config, definitions) {
      disables += 1;
      definitions.clear();
    },
    probeStdio: async () => ({
      ok: true,
      initialized: true,
      tools: [
        { name: 'early', inputSchema: { type: 'object' } },
        { name: 'missing', inputSchema: { type: 'object' } },
        { name: 'late', inputSchema: { type: 'object' } },
      ],
      toolCount: 3,
    }),
  });
  await h.start();
  try {
    const session = h.modelTools.get('mcp_connector_session_tools');
    const refreshed = await session.execute({
      action: 'refresh-catalog',
      connectionKey,
    }, { agent: h.agentA });
    assert.equal(refreshed.ok, true);
    const disablesBefore = disables;

    // 批次 A：[early, missing] 先发起激活（350ms 后因 missing 超时）；
    // 140ms 后批次 B：[late] 发起并发激活（截止约 490ms）；A 超时后立即发布 late，B 下一次轮询命中并提交。
    const batchA = session.execute({
      action: 'activate',
      connectionKey,
      publicNames: [earlyToolName, missingToolName],
      confirmed: true,
      expectedRevision: 0,
    }, { agent: h.agentA });

    await new Promise((resolve) => setTimeout(resolve, 140));
    const batchB = session.execute({
      action: 'activate',
      connectionKey,
      publicNames: [lateToolName],
      confirmed: true,
      expectedRevision: 0,
    }, { agent: h.agentA });

    const resA = await batchA;
    assert.equal(resA.ok, false);
    assert.equal(resA.code, 'PROVISION_TIMEOUT');
    assert.equal(disables, disablesBefore, 'failed batch A must not disable while batch B holds activation transaction');

    hostDefs.set(lateToolName, { name: lateToolName, execute() {} });
    const resB = await batchB;
    assert.equal(resB.ok, true, `concurrent batch B must succeed instead of GENERATION_CHANGED: ${JSON.stringify(resB)}`);
    assert.equal(disables, disablesBefore, 'shared connection must remain active until batch B commits');
    assert.equal(h.toolSchemas.has(lateToolName), true);
    assert.equal(h.canCallTool(h.agentA, lateToolName).allowed, true);
    assert.equal(h.canCallTool(h.agentA, earlyToolName).allowed, false);

    // 退场后通过立即失败（已取消）的激活验证无泄漏 hold：能立即回收。
    const deact = await session.execute({
      action: 'deactivate',
      connectionKey,
      publicNames: [lateToolName],
      expectedRevision: resB.detail.revision,
    }, { agent: h.agentA });
    assert.equal(deact.ok, true);
    assert.equal((await session.execute({ action: 'status' }, { agent: h.agentA })).detail.activeCount, 0);

    const aborted = new AbortController();
    aborted.abort();
    const abortCheck = await session.execute({
      action: 'activate',
      connectionKey,
      publicNames: [missingToolName],
      confirmed: true,
      expectedRevision: deact.detail.revision,
    }, { agent: h.agentA, signal: aborted.signal });
    assert.equal(abortCheck.ok, false);
    assert.ok(disables > disablesBefore, 'reclaiming after B deactivates must succeed with no leaked activation hold');
    assert.equal(h.toolSchemas.size, 0);
  } finally { h.dispose(); }
});
