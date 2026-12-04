import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { buildHealthSummary, connectionStateLabel } from '../lib/diagnostics.js';
import { createTranslator } from '../lib/i18n/index.js';
import { EN_DICTIONARY } from '../lib/i18n/locales/en.js';
import { probeStdioInitialization } from '../lib/mcp-validation.js';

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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function createInMemoryStorageDomain(initialConnections = []) {
  const tables = new Map();
  const tableFor = (name) => {
    if (!tables.has(name)) {
      const store = new Map();
      tables.set(name, {
        get: async (k) => store.get(k),
        put: async (k, v) => { store.set(k, structuredClone(v)); },
        delete: async (k) => store.delete(k),
        entries: () => [...store.entries()].map(([k, v]) => [k, structuredClone(v)]),
      });
    }
    return tables.get(name);
  };
  const connTable = tableFor('connections');
  for (const rec of initialConnections) {
    connTable.put(rec.key, rec);
  }
  return {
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

function createPluginHarness({ initialConnections = [], onProvision, onDisable, probeStdioImpl } = {}) {
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredRoutes = new Map();
  const loaderEntries = new Map();
  const cleanups = [];
  const toolSchemas = new Map();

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
  const connectionSvc = {
    admit: () => ({ peer: { id: 'p1', principal: { kind: 'owner' } } }),
  };
  const workspaceRegistrySvc = { list: () => [], get: () => undefined };
  const storageDomainSvc = createInMemoryStorageDomain(initialConnections);

  const services = {
    agents: agentsSvc,
    tools: toolsSvc,
    loader: loaderSvc,
    commands: commandsSvc,
    webServer: webServerSvc,
    webStartup: { trustedHosts: ['127.0.0.1:3000'] },
    connection: connectionSvc,
    workspaceRegistry: workspaceRegistrySvc,
    storageDomain: storageDomainSvc,
  };

  const ctx = {
    ...services,
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    on: () => () => {},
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
    __sessionToolGrantsPath: join(mkdtempSync(join(tmpdir(), 'mcp-grants-status-')), 'session-tool-grants.json'),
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
    __probeStdio: probeStdioImpl,
  };

  async function callWebApi(method, params = {}) {
    const route = registeredRoutes.get('/mcp-connector/api');
    assert.ok(route, '/mcp-connector/api route must be registered');
    const req = Readable.from([Buffer.from(JSON.stringify({ method, params }), 'utf8')]);
    req.method = 'POST';
    req.url = '/mcp-connector/api';
    req.headers = {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'content-type': 'application/json',
    };
    const res = mockRes();
    await route.handler(req, res);
    return JSON.parse(res.state.body);
  }

  return {
    agent,
    toolSchemas,
    loaderEntries,
    registeredTools,
    command: (name) => registeredCommands.get(name),
    callWebApi,
    async start() {
      await apply(ctx, config);
    },
    dispose() {
      for (const fn of cleanups) fn();
    },
  };
}

test('dormant session connection reports dormant state + Chinese/English labels without unknown, and refreshes health + discovery on wakeup and mode change', async () => {
  const now = Date.now();
  const sessionRec = {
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
  };

  const provisionedIds = [];
  const disabledIds = [];
  const h = createPluginHarness({
    initialConnections: [sessionRec],
    onProvision: async (id, _cfg, schemas) => {
      provisionedIds.push(id);
      schemas.set('mcp__tmdb__search', { name: 'mcp__tmdb__search', title: 'search', description: 'Search TMDB' });
    },
    onDisable: async (id, _cfg, schemas) => {
      disabledIds.push(id);
      schemas.delete('mcp__tmdb__search');
    },
  });

  await h.start();
  try {
    // 1. Startup must not spawn dormant session server; status & healthCheck & toolsList must report dormant (not unknown)
    assert.deepEqual(provisionedIds, []);
    const statusInitial = await h.callWebApi('status');
    assert.equal(statusInitial.ok, true);
    const itemInitial = statusInitial.detail.items.find((it) => it.key === 'json-tmdb');
    assert.equal(itemInitial.connectionState, 'dormant');
    assert.equal(itemInitial.diagnostic.state, 'dormant');
    assert.match(itemInitial.diagnostic.message, /休眠：按会话启用，未拉起/);
    assert.match(itemInitial.diagnostic.action, /执行 \/mcp tmdb 拉起/);

    const statusTool = h.registeredTools.get('mcp_connector_status');
    const renderedStatus = statusTool.output.render({}, statusInitial);
    assert.match(renderedStatus[0].text, /休眠/);
    assert.doesNotMatch(renderedStatus[0].text, /状态未知|查看 Host 日志/);

    const hcDormant = await h.callWebApi('healthCheck');
    assert.equal(hcDormant.ok, true);
    assert.equal(hcDormant.detail.items[0].connectionState, 'dormant');

    // 2. Wakeup via /mcp tmdb -> provisions, immediately updates health to healthy, and schedules discovery
    const slashRes = await h.command('mcp').handler({ rawInput: '/mcp tmdb', agent: h.agent });
    assert.equal(slashRes.kind, 'success');
    assert.match(slashRes.text, /已为当前会话激活/);
    assert.deepEqual(provisionedIds, ['mcp-json-tmdb']);

    const statusAwake = await h.callWebApi('status');
    const itemAwake = statusAwake.detail.items.find((it) => it.key === 'json-tmdb');
    assert.equal(itemAwake.connectionState, 'healthy');

    // Wait briefly for scheduled discovery (100ms timer) instead of 60s-15min polling
    await new Promise((r) => setTimeout(r, 220));
    const searchRes = await h.callWebApi('toolSearch', { query: 'search' });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.detail.items.some((t) => t.publicName === 'mcp__tmdb__search'), true);

    // 3. Drop /mcp -> idle release -> wait -> mode change linkage test
    await h.command('mcp').handler({ rawInput: '/mcp drop tmdb', agent: h.agent });

    // Mode switch: session -> always immediately provisions and triggers discovery + healthy status
    const toAlways = await h.callWebApi('setInjectionMode', { key: 'json-tmdb', mode: 'always' });
    assert.equal(toAlways.ok, true);
    const statusAlways = await h.callWebApi('status');
    assert.equal(statusAlways.detail.items[0].connectionState, 'healthy');
    assert.equal(statusAlways.detail.items[0].injectionMode, 'always');

    // Mode switch: always -> session with 0 active session refs immediately disables and enters dormant
    const toSession = await h.callWebApi('setInjectionMode', { key: 'json-tmdb', mode: 'session' });
    assert.equal(toSession.ok, true);
    assert.equal(toSession.detail.dormant, true);
    assert.match(toSession.message, /已休眠释放进程/);
    assert.equal(disabledIds.includes('mcp-json-tmdb'), true);

    const statusBackDormant = await h.callWebApi('status');
    assert.equal(statusBackDormant.detail.items[0].connectionState, 'dormant');
  } finally {
    h.dispose();
  }
});

test('UI and i18n cover dormant and no-tools labels cleanly in both zh-CN and en without raw English leakage or blanks', () => {
  const uiHtml = readFileSync(join(ROOT, 'ui/index.html'), 'utf8');
  assert.match(uiHtml, /dormant:\s*'休眠'/);
  assert.match(uiHtml, /"休眠":\s*"Dormant"/);
  assert.match(uiHtml, /"休眠：按会话启用，未拉起":\s*"Dormant: enabled per session, not started"/);
  assert.match(uiHtml, /"执行 \/mcp <server> 拉起":\s*"Run \/mcp <server> to start"/);

  const tZh = createTranslator('zh-CN', { en: EN_DICTIONARY });
  const tEn = createTranslator('en', { en: EN_DICTIONARY });
  assert.equal(connectionStateLabel(tZh, 'dormant'), '休眠');
  assert.equal(connectionStateLabel(tEn, 'dormant'), 'Dormant');

  const summaryZh = buildHealthSummary({
    connectorId: '__json__',
    records: [{ key: 'k1', serverName: 'tmdb', enabled: true }],
    results: [{ ok: true, kind: 'dormant', code: 'dormant', serverName: 'tmdb' }],
    t: tZh,
  });
  assert.equal(summaryZh.connectionState, 'dormant');
  assert.equal(summaryZh.label, '休眠');
  assert.equal(summaryZh.diagnostic.message, '休眠：按会话启用，未拉起');
  assert.equal(summaryZh.diagnostic.action, '执行 /mcp tmdb 拉起');

  const summaryEn = buildHealthSummary({
    connectorId: '__json__',
    records: [{ key: 'k1', serverName: 'tmdb', enabled: true }],
    results: [{ ok: true, kind: 'dormant', code: 'dormant', serverName: 'tmdb' }],
    t: tEn,
  });
  assert.equal(summaryEn.connectionState, 'dormant');
  assert.equal(summaryEn.label, 'Dormant');
  assert.equal(summaryEn.diagnostic.message, 'Dormant: enabled per session, not started');
  assert.equal(summaryEn.diagnostic.action, 'Run /mcp tmdb to start');
});

test('valid 0-tool stdio MCP server probes cleanly and reports healthy instead of unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-zero-tool-'));
  const serverPath = join(dir, 'zero-tool-server.mjs');
  writeFileSync(serverPath, [
    "import { createInterface } from 'node:readline';",
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    "rl.on('line', (line) => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') {",
    '    process.stdout.write(JSON.stringify({',
    "      jsonrpc: '2.0', id: msg.id,",
    "      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'zero-tool', version: '1.0.0' } },",
    "    }) + '\\n');",
    "  } else if (msg.method === 'tools/list') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');",
    '  }',
    '});',
  ].join('\n'), 'utf8');

  try {
    const zeroRec = {
      key: 'json-zero',
      connectorId: '__json__',
      kind: 'json',
      name: 'Zero Tool',
      serverName: 'zero-tool',
      transport: 'stdio',
      command: process.execPath,
      args: [serverPath],
      env: {},
      cwd: ROOT,
      headers: {},
      enabled: true,
      injectionMode: 'always',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const directProbe = await probeStdioInitialization(zeroRec, { timeoutMs: 3000 });
    assert.equal(directProbe.ok, true);
    assert.equal(directProbe.initialized, true);
    assert.equal(directProbe.toolCount, 0);

    const brokenRec = {
      ...zeroRec,
      key: 'json-broken',
      serverName: 'broken',
      args: ['-e', 'process.exit(1)'],
    };

    const h = createPluginHarness({
      initialConnections: [zeroRec, brokenRec],
      onProvision: async () => {},
    });
    await h.start();
    try {
      const hc = await h.callWebApi('healthCheck');
      assert.equal(hc.ok, true);
      const st = await h.callWebApi('status');
      const zeroItem = st.detail.items.find((it) => it.key === 'json-zero');
      const brokenItem = st.detail.items.find((it) => it.key === 'json-broken');

      assert.equal(zeroItem.connectionState, 'healthy');
      assert.equal(zeroItem.diagnostic.code, 'no-tools');
      assert.match(zeroItem.diagnostic.message, /可用但无工具/);

      // Broken stdio server must NOT be reported healthy
      assert.equal(brokenItem.connectionState, 'unknown');

      // toolsList also keeps 0-tool server healthy rather than flipping to unknown
      const tl = await h.callWebApi('toolsList', { connectorId: '__json__', connectionKey: 'json-zero' });
      assert.equal(tl.ok, true);
      assert.equal(tl.detail.connectionState, 'healthy');
      assert.equal(tl.detail.servers[0].zeroTools, true);
      assert.equal(tl.detail.servers[0].unknown, false);
    } finally {
      h.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
