/**
 * 外部 MCP 配置发现与一键同步（scan / import）的测试。
 *
 * 覆盖三层：
 *   1. 纯扫描器 `lib/external-mcp-scan.js`：DSH 会话级 / 工作区 .mcp.json / cordis.patch.yml /
 *      运行时 loader，以及 Claude Code、Cursor、Gemini(httpUrl)、Codex(TOML 内联 env) 白名单；
 *   2. 脱敏：对外候选与 `scanExternalMcp` 返回体里绝不出现 env / headers 取值或带凭据的 URL；
 *   3. 插件集成：真实 Cordis + 真实 `@deepseek-ai/dsh-tools` 注册契约，以及
 *      normalizeJsonImport → prepareCustomConnections → commitScopedWithSnapshot(mapping)
 *      → connection_scopes / snapshot 的端到端导入，含 alreadyManaged / hostConflict 防护。
 *
 * 所有文件都写在 mkdtemp 目录里，并显式注入 `__externalScanHome` / `__externalScanHomedir`，
 * 绝不让测试读到或写到用户真实的 `~/.dsh`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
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

const scan = await import('../lib/external-mcp-scan.js');

/* ───────────────────────────── 夹具 ───────────────────────────── */

const SECRETS = Object.freeze({
  sessionEnv: 'sk-live-SESSION-TOPSECRET',
  workspaceEnv: 'WORKSPACE-ENV-SECRET',
  workspaceHeader: 'Bearer WORKSPACE-HEADER-SECRET',
  workspaceQuery: 'QUERY-TOKEN-SECRET',
  claudeProject: 'CLAUDE-PROJECT-SECRET',
  codexEnv: 'CODEX-ENV-SECRET',
});

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * 造一台「装了多个 Agent」的假机器：
 *   dsh/       DSH_HOME，含 mcp-session-servers.json 与 profiles 下的 cordis.patch.yml
 *   home/      宿主用户目录，含 Claude Code / Cursor / Gemini / Codex 配置
 *   ws-one/    工作区根目录，含 .mcp.json
 */
function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ext-scan-'));
  const dshHome = join(root, 'dsh');
  const home = join(root, 'home');
  const wsPath = join(root, 'ws-one');
  mkdirSync(wsPath, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeJson(join(dshHome, 'mcp-session-servers.json'), {
    servers: {
      'h3-art': {
        serverName: 'h3-art',
        transport: 'stdio',
        command: 'python',
        args: ['/opt/h3/server.py', '--port', '7777'],
        env: { H3_TOKEN: SECRETS.sessionEnv },
      },
    },
  });

  writeJson(join(wsPath, '.mcp.json'), {
    mcpServers: {
      'proj-search': {
        type: 'http',
        url: 'https://mcp.example.com/v1/mcp?token=' + SECRETS.workspaceQuery,
        headers: { Authorization: SECRETS.workspaceHeader, 'X-Tenant': 'team-a' },
      },
      'proj-local': { command: 'node', args: ['srv.js'], env: { PROJ_KEY: SECRETS.workspaceEnv } },
    },
  });

  writeJson(join(home, '.claude.json'), {
    mcpServers: { 'claude-global': { command: 'npx', args: ['-y', '@acme/mcp'] } },
    projects: {
      [wsPath]: {
        mcpServers: {
          'claude-project': { command: 'node', args: ['p.js'], env: { CC_TOKEN: SECRETS.claudeProject } },
        },
      },
    },
  });

  writeJson(join(home, '.cursor', 'mcp.json'), {
    mcpServers: {
      'patch-plain': { command: 'node', args: ['cursor-patch.js'] },
      'host-mounted': { command: 'node', args: ['cursor-hosted.js'] },
    },
  });

  writeJson(join(home, '.gemini', 'settings.json'), {
    mcpServers: { 'gemini-remote': { httpUrl: 'https://gemini.example.com/mcp' } },
  });

  writeText(join(home, '.codex', 'config.toml'), [
    '[mcp_servers.codex-srv]',
    'command = "node"',
    'args = ["x.js", "--flag"]',
    'env = { "CODEX_TOKEN" = "' + SECRETS.codexEnv + '", "MODE" = "fast" }',
    '',
  ].join('\n'));

  // 两个 patch 层：base 声明三行（一行含 !!js、一行禁用），override 按 id 重新启用。
  writeText(join(dshHome, 'profiles', 'base', 'cordis.patch.yml'), [
    '# base layer',
    '- insert:',
    '    - id: mcp-patch-on',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: patch-on',
    '        transport: stdio',
    '        command: "node"',
    '        args:',
    '          - "--mode"',
    '          - "fast"',
    '        env:',
    '          MCP_TOKEN: !!js process.env.MCP_TOKEN',
    '',
    '    - id: mcp-patch-off',
    '      disabled: true',
    '      name: dsh-mcp-client',
    '      config:',
    '        serverName: patch-off',
    '        transport: streamable-http',
    '        url: "https://patch.example.com/mcp"',
    '',
    '    - id: mcp-patch-plain',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: patch-plain',
    '        transport: stdio',
    '        command: "node"',
    '',
  ].join('\n'));

  writeText(join(dshHome, 'profiles', 'override', 'cordis.patch.yml'), [
    '- id: mcp-patch-off',
    '  disabled: false',
    '',
  ].join('\n'));

  return { root, dshHome, home, wsPath };
}

function cleanup(fixture) {
  try { rmSync(fixture.root, { recursive: true, force: true }); } catch {}
}

const WORKSPACES = (fixture) => [{ id: 'ws-one', title: '项目一', path: fixture.wsPath }];

const LOADER = {
  entries: () => [
    // 本插件纳管的条目：id 前缀 + key 命中 managedConnections → 不是外部冲突。
    { id: 'mcp-json-h3-art', options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'h3-art', transport: 'stdio', command: 'python' } } },
    // 未纳管、启用中：同名再挂载会撞工具名。
    { id: 'external-hosted', options: { name: 'dsh-mcp-client', config: { serverName: 'host-mounted', transport: 'stdio', command: 'node' } } },
  ],
};

const MANAGED = [{ key: 'json-h3-art', serverName: 'h3-art' }];

async function scanFixture(fixture, overrides = {}) {
  return scan.discoverExternalMcpServers({
    homedir: fixture.home,
    dshHome: fixture.dshHome,
    workspaces: WORKSPACES(fixture),
    managedConnections: MANAGED,
    managedEntryPrefix: 'mcp',
    loader: LOADER,
    ...overrides,
  });
}

/* ───────────────────────── 1. 扫描：DSH 本地高频源 ───────────────────────── */

test('scan: DSH 会话级配置同时兼容 { servers } 与 { mcpServers }，默认按会话注入', async () => {
  const fixture = makeFixture();
  try {
    const first = await scanFixture(fixture);
    const h3 = first.items.find((item) => item.name === 'h3-art');
    assert.ok(h3, 'mcp-session-servers.json 的 servers 形状必须被发现');
    assert.equal(h3.sourceId, 'dsh-session');
    assert.equal(h3.transport, 'stdio');
    assert.equal(h3.suggestedInjectionMode, 'session');
    assert.equal(h3.suggestedScope, 'global');
    assert.deepEqual(Object.keys(h3.env), ['H3_TOKEN']);
    assert.deepEqual(h3.args, ['/opt/h3/server.py', '--port', '7777']);
    // managedConnections 里已有同名 serverName → 已纳管，不可再导入。
    assert.equal(h3.alreadyManaged, true);
    assert.equal(h3.importable, false);
    assert.equal(h3.skipReason, 'already-managed');

    writeJson(join(fixture.dshHome, 'mcp-session-servers.json'), {
      mcpServers: { 'session-alt': { command: 'node', args: ['alt.js'] } },
    });
    const second = await scanFixture(fixture);
    const alt = second.items.find((item) => item.name === 'session-alt');
    assert.ok(alt, 'mcpServers 形状必须被发现');
    assert.equal(alt.transport, 'stdio');
    assert.equal(alt.importable, true);
  } finally { cleanup(fixture); }
});

test('scan: 工作区 .mcp.json 推荐 project 作用域，Claude Code 项目条目按路径匹配工作区', async () => {
  const fixture = makeFixture();
  try {
    const result = await scanFixture(fixture);
    const byName = new Map(result.items.map((item) => [item.name, item]));

    const projSearch = byName.get('proj-search');
    assert.ok(projSearch);
    assert.equal(projSearch.transport, 'streamable-http');
    assert.equal(projSearch.suggestedScope, 'project');
    assert.equal(projSearch.suggestedWorkspaceId, 'ws-one');
    assert.equal(projSearch.suggestedWorkspaceTitle, '项目一');

    const projLocal = byName.get('proj-local');
    assert.equal(projLocal.suggestedScope, 'project');
    assert.equal(projLocal.importable, true);

    const claudeGlobal = byName.get('claude-global');
    assert.ok(claudeGlobal);
    assert.equal(claudeGlobal.sourceApp, 'claude-code');
    assert.equal(claudeGlobal.suggestedScope, 'global');

    const claudeProject = byName.get('claude-project');
    assert.ok(claudeProject, 'projects.<path>.mcpServers 必须被发现');
    assert.equal(claudeProject.suggestedScope, 'project');
    assert.equal(claudeProject.suggestedWorkspaceId, 'ws-one');
    assert.deepEqual(Object.keys(claudeProject.env), ['CC_TOKEN']);
  } finally { cleanup(fixture); }
});

test('scan: Gemini 的 httpUrl 归一为 streamable-http，Codex TOML 读取内联 env 与字符串数组', async () => {
  const fixture = makeFixture();
  try {
    const result = await scanFixture(fixture);
    const gemini = result.items.find((item) => item.name === 'gemini-remote');
    assert.ok(gemini);
    assert.equal(gemini.transport, 'streamable-http');
    assert.equal(gemini.url, 'https://gemini.example.com/mcp');
    assert.equal(gemini.sourceApp, 'gemini-cli');

    const codex = result.items.find((item) => item.name === 'codex-srv');
    assert.ok(codex);
    assert.equal(codex.transport, 'stdio');
    assert.equal(codex.command, 'node');
    assert.deepEqual(codex.args, ['x.js', '--flag']);
    assert.deepEqual(Object.keys(codex.env).sort(), ['CODEX_TOKEN', 'MODE']);
    assert.equal(codex.env.CODEX_TOKEN, SECRETS.codexEnv);
  } finally { cleanup(fixture); }
});

test('scan: cordis.patch.yml 识别 !!js、禁用行与分层生效状态，运行时未纳管挂载标记 hostConflict', async () => {
  const fixture = makeFixture();
  try {
    const result = await scanFixture(fixture);
    const patchOn = result.items.find((item) => item.name === 'patch-on');
    assert.ok(patchOn, 'insert 行必须被发现');
    assert.equal(patchOn.hasJsExpr, true);
    assert.equal(patchOn.importable, false);
    assert.equal(patchOn.skipReason, 'js-expression');

    const patchOff = result.items.find((item) => item.name === 'patch-off');
    assert.ok(patchOff);
    assert.equal(patchOff.enabled, true, '后一层 disabled:false 必须重新启用该行');

    // cordis 里启用的 patch-plain 与 Cursor 同名行冲突：宿主已有挂载。
    const cursorPatchPlain = result.items.find((item) => item.name === 'patch-plain' && item.sourceId.startsWith('host:cursor'));
    assert.ok(cursorPatchPlain);
    assert.equal(cursorPatchPlain.hostConflict, true);
    assert.equal(cursorPatchPlain.importable, false);
    assert.equal(cursorPatchPlain.skipReason, 'host-conflict');

    // loader 里未纳管且启用中的同名条目同样构成冲突。
    const cursorHosted = result.items.find((item) => item.name === 'host-mounted');
    assert.equal(cursorHosted.hostConflict, true);

    assert.ok(result.hostOwnedCount >= 1, 'hostOwnedCount 必须计入启用中的未纳管挂载');
    // 受管 loader 条目不算宿主冲突。
    const h3 = result.items.find((item) => item.name === 'h3-art');
    assert.equal(h3.hostConflict, false);
    // 两个 patch 层都要出现在 sources 里，且 override 层可读。
    const layerIds = result.sources.filter((item) => item.app === 'dsh-cordis').map((item) => item.id);
    assert.ok(layerIds.some((id) => id.includes('base')));
    assert.ok(layerIds.some((id) => id.includes('override')));
  } finally { cleanup(fixture); }
});

/* ───────────────────────── 2. 脱敏 ───────────────────────── */

test('scan: toPublicExternalCandidate 绝不返回 env / headers 取值或带凭据的 URL', async () => {
  const fixture = makeFixture();
  try {
    const result = await scanFixture(fixture);
    const publicItems = result.items.map((item) => scan.toPublicExternalCandidate(item));
    const blob = JSON.stringify(publicItems);

    for (const secret of [
      SECRETS.sessionEnv,
      SECRETS.workspaceEnv,
      SECRETS.workspaceHeader,
      SECRETS.workspaceQuery,
      SECRETS.claudeProject,
      SECRETS.codexEnv,
    ]) {
      assert.equal(blob.includes(secret), false, 'scan 结果不得包含真实凭据取值: ' + secret);
    }
    assert.equal(blob.includes('Bearer '), false, '不得回显 Authorization 头取值');

    const projSearch = publicItems.find((item) => item.name === 'proj-search');
    assert.equal(projSearch.urlPreview.includes(SECRETS.workspaceQuery), false);
    assert.equal(projSearch.urlPreview.includes('token='), false);
    assert.match(projSearch.urlPreview, /mcp\.example\.com/);
    assert.deepEqual(projSearch.headerKeys, ['Authorization', 'X-Tenant']);
    assert.deepEqual(projSearch.envKeys, []);

    const h3 = publicItems.find((item) => item.name === 'h3-art');
    assert.deepEqual(h3.envKeys, ['H3_TOKEN']);
    assert.match(h3.commandPreview, /server\.py/);

    // 内部候选仍然保留真实配置：导入时按 (sourceId, name) 在服务端重新解析。
    const internal = result.items.find((item) => item.name === 'proj-search');
    assert.equal(internal.headers.Authorization, SECRETS.workspaceHeader);
  } finally { cleanup(fixture); }
});

/* ───────────────────────── 3. 插件集成 ───────────────────────── */

function makeFakeStorageDomain() {
  const stores = new Map();
  const ensure = (table) => {
    if (!stores.has(table)) stores.set(table, new Map());
    return stores.get(table);
  };
  return {
    async open(def) {
      assert.ok(def && def.tables, 'defineConnectorDomain() should produce table definitions');
      const tables = new Map();
      for (const tableName of Object.keys(def.tables)) {
        const map = ensure(tableName);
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
      return { tables, on: () => () => {}, async close() {} };
    },
    seed(table, key, value) { ensure(table).set(key, value); },
    table(table) { return ensure(table); },
  };
}

function seedRecord(overrides = {}) {
  const now = Date.now();
  return {
    key: 'json-h3-art',
    connectorId: '__json__',
    kind: 'json',
    name: 'h3-art',
    serverName: 'h3-art',
    transport: 'stdio',
    command: 'python',
    args: ['/opt/h3/server.py'],
    env: {},
    headers: {},
    enabled: false,
    injectionMode: 'session',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const noopLoader = () => ({
  entries: () => [],
  create: async () => {},
  update: async () => {},
  remove: async () => {},
  disable: async () => {},
  enable: async () => {},
});

/**
 * 启动真实插件。`realTools` 为 true 时用真实 `@deepseek-ai/dsh-tools` 的 ToolsService
 * （逐条校验 output 契约），否则用一个只记录定义、带 guard 的假 tools 服务。
 */
async function bootPlugin(t, { fixture, realTools = false, connections = [], loader = null } = {}) {
  if (!asarStatus.ok || !existsSync(join(DEFAULT_ASAR_DEPS_ROOT, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) {
    t.skip('app.asar dependencies unavailable: ' + (asarStatus.reason || 'missing extracted packages'));
    return null;
  }

  const [{ Context }, plugin] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('../lib/index.js'),
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-ext-boot-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDir;
  const ctx = new Context();
  const storage = makeFakeStorageDomain();
  for (const record of connections) storage.seed('connections', record.key, record);
  const fakeTools = new Map();

  try {
    if (realTools) {
      const { ToolsService } = await import('@deepseek-ai/dsh-tools');
      ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} });
      await ctx.plugin(ToolsService);
    } else {
      ctx.provide('tools', {
        definitions: () => [],
        register: (def) => { fakeTools.set(def.name, def); return () => {}; },
        guard: () => () => {},
        restrict: () => () => {},
      });
    }
    ctx.provide('storageDomain', storage);
    ctx.provide('loader', loader ?? noopLoader());
    ctx.provide('workspaceRegistry', {
      list: () => (fixture ? WORKSPACES(fixture) : []),
      get: () => (fixture ? { id: 'ws-one', title: '项目一', path: fixture.wsPath } : null),
      findByPath: () => null,
    });

    const errors = [];
    ctx.on('internal/error', (err) => errors.push(err?.stack || err?.message || String(err)));
    const fork = ctx.plugin(plugin, {
      catalogUrl: '',
      persistSecrets: true,
      openBrowser: false,
      __sessionToolGrantsDisabled: true,
      __metricsDisabled: true,
      __externalScanHome: fixture?.dshHome,
      __externalScanHomedir: fixture?.home,
    });
    await fork;

    const definitions = () => (realTools ? ctx.tools.definitions() : [...fakeTools.values()]);
    return {
      ctx,
      fork,
      storage,
      errors,
      definitions,
      tool(name) { return definitions().find((def) => def.name === name); },
      async dispose() {
        await fork.dispose();
        try { await ctx.fiber.dispose(); } catch {}
      },
    };
  } finally {
    t.after(() => {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      rmSync(tmpDir, { recursive: true, force: true });
    });
  }
}

test('host contract: mcp_connector_sync_external 通过真实 dsh-tools 注册契约并返回可渲染结果', async (t) => {
  const fixture = makeFixture();
  const host = await bootPlugin(t, { fixture, realTools: true });
  if (!host) { cleanup(fixture); return; }
  try {
    const { validateJsonSchemaValue } = await import('@deepseek-ai/dsh-tools');
    assert.deepEqual(host.errors, [], 'plugin boot must not raise Cordis internal errors');

    const tool = host.tool('mcp_connector_sync_external');
    assert.ok(tool, 'mcp_connector_sync_external must be registered under the real ToolsService');
    assert.ok(tool.output && typeof tool.output.render === 'function', 'tool must declare output { schema, render }');
    assert.deepEqual(tool.parameters.required, ['action']);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.parameters.properties.action.enum, ['scan', 'import']);

    const scanned = await tool.execute({ action: 'scan' }, {});
    assert.equal(scanned.ok, true);
    validateJsonSchemaValue(tool.output.schema, scanned);
    const blob = JSON.stringify(scanned);
    for (const secret of Object.values(SECRETS)) {
      assert.equal(blob.includes(secret), false, 'scanExternalMcp 返回体不得包含真实凭据: ' + secret);
    }
    assert.ok(scanned.detail.total >= 1);
    assert.ok(scanned.detail.sources.some((item) => item.app === 'dsh-session'));
    const rendered = tool.output.render({ action: 'scan' }, scanned);
    assert.equal(rendered[0].type, 'text');
    assert.match(rendered[0].text, /h3-art|会话/);

    const badAction = await tool.execute({ action: 'bogus' }, {});
    assert.equal(badAction.ok, false);
    validateJsonSchemaValue(tool.output.schema, badAction);
  } finally {
    await host.dispose();
    cleanup(fixture);
  }
});

test('import: 端到端走通 normalizeJsonImport → connection_scopes → snapshot（global，session 注入）', async (t) => {
  const fixture = makeFixture();
  const host = await bootPlugin(t, { fixture });
  if (!host) { cleanup(fixture); return; }
  try {
    const tool = host.tool('mcp_connector_sync_external');
    assert.ok(tool);

    const result = await tool.execute({
      action: 'import',
      items: ['dsh-session::h3-art', 'proj-local'],
      scope: 'global',
    }, {});
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.detail.keys.sort(), ['json-h3-art', 'json-proj-local']);
    assert.equal(result.detail.injectionMode, 'session');

    const connections = host.storage.table('connections');
    const h3 = connections.get('json-h3-art');
    assert.ok(h3, '导入后必须落库');
    assert.equal(h3.kind, 'json');
    assert.equal(h3.transport, 'stdio');
    assert.equal(h3.command, 'python');
    assert.deepEqual(h3.env, { H3_TOKEN: SECRETS.sessionEnv }, '真实 env 只在服务端落库');
    assert.equal(h3.injectionMode, 'session', '缺省按会话按需注入');

    const projLocal = connections.get('json-proj-local');
    assert.ok(projLocal);
    assert.equal(projLocal.injectionMode, 'session');

    // 作用域：作用域事务必须真的跑过（revision 递增）；global 是缺省绑定，
    // 当绑定与 legacy-global 等价时不写冗余文档，因此这里接受「无文档」与「global=true」。
    assert.equal(typeof result.detail.scopeRevision, 'number', '导入必须经过作用域事务');
    const scopes = host.storage.table('connection_scopes');
    const scopeDoc = [...scopes.values()][0];
    const binding = scopeDoc ? (scopeDoc.bindings ?? []).find((item) => item.connectionKey === 'json-h3-art') : undefined;
    assert.ok(binding === undefined || binding.global === true, '全局导入后的绑定必须是全局或沿用 legacy 全局');

    // 快照：reason=import。
    const snapshots = host.storage.table('snapshots');
    const snapshotValues = [...snapshots.values()];
    assert.ok(snapshotValues.length >= 1, '导入必须留下可回滚快照');
    assert.ok(snapshotValues.some((item) => item.reason === 'import'));
  } finally {
    await host.dispose();
    cleanup(fixture);
  }
});

test('import: project 作用域与 injectionMode=always 生效', async (t) => {
  const fixture = makeFixture();
  const host = await bootPlugin(t, { fixture });
  if (!host) { cleanup(fixture); return; }
  try {
    const tool = host.tool('mcp_connector_sync_external');
    const result = await tool.execute({
      action: 'import',
      items: ['dsh-session::h3-art'],
      scope: 'project',
      workspaceId: 'ws-one',
      injectionMode: 'always',
    }, {});
    assert.equal(result.ok, true, result.message);

    const record = host.storage.table('connections').get('json-h3-art');
    assert.equal(record.injectionMode, 'always');

    const scopeDoc = [...host.storage.table('connection_scopes').values()].find((item) => item.key === 'active');
    assert.ok(scopeDoc, 'project 作用域必须写入 connection_scopes');
    const binding = (scopeDoc.bindings ?? []).find((item) => item.connectionKey === 'json-h3-art');
    assert.ok(binding, 'project 绑定必须存在');
    assert.deepEqual(binding.projects, ['ws-one']);
    assert.equal(binding.global, false);
  } finally {
    await host.dispose();
    cleanup(fixture);
  }
});

test('import: alreadyManaged / hostConflict / !!js / 未找到 均记入 skipped 且不写入任何连接', async (t) => {
  const fixture = makeFixture();
  const host = await bootPlugin(t, {
    fixture,
    connections: [seedRecord()],
    loader: {
      entries: LOADER.entries,
      create: async () => {},
      update: async () => {},
      remove: async () => {},
      disable: async () => {},
      enable: async () => {},
    },
  });
  if (!host) { cleanup(fixture); return; }
  try {
    const tool = host.tool('mcp_connector_sync_external');
    const before = host.storage.table('connections').size;

    const result = await tool.execute({
      action: 'import',
      items: ['h3-art', 'patch-on', 'host-mounted', 'no-such-server'],
      scope: 'global',
    }, {});
    assert.equal(result.ok, false, '全部被拒时必须明确失败并说明原因: ' + JSON.stringify(result));
    const reasons = (result.detail?.skipped ?? []).map((item) => item.reason).sort();
    assert.deepEqual(reasons, ['already-managed', 'host-conflict', 'js-expression', 'not-found'], JSON.stringify(result));
    assert.match(result.message, /没有可导入的外部 MCP 配置/);
    assert.equal(host.storage.table('connections').size, before, '被拒的请求不得写入连接');

    // 勾选一个合法项 + 一个冲突项：合法项成功，冲突项进 skipped。
    const mixed = await tool.execute({
      action: 'import',
      items: ['proj-local', 'patch-on'],
      scope: 'global',
    }, {});
    assert.equal(mixed.ok, true, mixed.message);
    assert.deepEqual(mixed.detail.keys, ['json-proj-local']);
    assert.deepEqual(mixed.detail.skipped.map((item) => item.reason), ['js-expression']);
    assert.match(mixed.message, /跳过/);
  } finally {
    await host.dispose();
    cleanup(fixture);
  }
});

test('scan/import: includeManaged 控制已纳管项是否出现在扫描结果里', async (t) => {
  const fixture = makeFixture();
  const host = await bootPlugin(t, { fixture, connections: [seedRecord()] });
  if (!host) { cleanup(fixture); return; }
  try {
    const tool = host.tool('mcp_connector_sync_external');
    const hidden = await tool.execute({ action: 'scan' }, {});
    assert.equal(hidden.ok, true);
    assert.equal(hidden.detail.items.some((item) => item.name === 'h3-art'), false);

    const shown = await tool.execute({ action: 'scan', includeManaged: true }, {});
    const h3 = shown.detail.items.find((item) => item.name === 'h3-art');
    assert.ok(h3);
    assert.equal(h3.alreadyManaged, true);
    assert.equal(h3.importable, false);
  } finally {
    await host.dispose();
    cleanup(fixture);
  }
});

test('i18n: 新增的外部同步文案在英文词典里没有缺项', async () => {
  const { EN_DICTIONARY } = await import('../lib/i18n/locales/en.js');
  const { createTranslator } = await import('../lib/i18n/index.js');
  const tEn = createTranslator('en', { en: EN_DICTIONARY });
  const ids = [
    '已扫描本机外部 MCP 配置：{total} 项，{importable} 项可导入',
    '未发现本机可导入的外部 MCP 配置',
    '扫描本机外部 MCP 配置失败: {error}',
    '没有可导入的外部 MCP 配置：{summary}',
    '没有可导入的外部 MCP 配置：请先扫描并勾选要导入的服务',
    '已从本机配置导入 {count} 个 MCP 连接{extra}',
    '已保存 {count} 条外部配置，其中 {pending} 条待身份验证；请在已安装页逐项授权{extra}',
    '外部配置导入失败: {error}',
    '已纳管',
    '宿主已挂载同名服务',
    '含 !!js 表达式',
    '缺少 command 或 url',
    '明文 HTTP 仅允许回环地址',
    '可导入',
    '宿主已挂载冲突',
    '不可导入',
    'action 必须是 scan 或 import',
    '跳过 {count} 项：',
    'DSH 会话级 MCP',
    'DSH 工作区 .mcp.json',
    'DSH 运行时已挂载',
    '<已隐藏>',
  ];
  const missing = ids.filter((id) => tEn.missing(id));
  assert.deepEqual(missing, [], '英文词典缺项: ' + missing.join(' | '));

  const pub = scan.toPublicExternalCandidate({
    sourceId: 'dsh-session',
    sourceApp: 'dsh-session',
    name: 'srv',
    url: 'https://example.com/mcp?token=abc',
  }, { t: tEn });
  assert.equal(pub.sourceLabel, 'DSH session MCP');
  assert.equal(pub.urlPreview, 'https://example.com/mcp?<redacted>');
});

test('ui: 添加连接弹窗含「本机扫描」页签、扫描与导入入口，且英文词典覆盖新文案', async () => {
  const { readFileSync } = await import('node:fs');
  const uiHtml = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(uiHtml, /openAdd\('scan'\)/, 'addTabs 必须提供 scan 页签');
  assert.match(uiHtml, /scanExternalMcp/, '必须调用 scanExternalMcp');
  assert.match(uiHtml, /importExternalMcp/, '必须调用 importExternalMcp');
  assert.match(uiHtml, /#scan-results/, '必须有扫描结果容器');
  assert.match(uiHtml, /scopeFieldHtml\(\{ id: 'scan-scope' \}\)/, '必须复用 scopeFieldHtml');
  assert.match(uiHtml, /id="scan-injection"/, '必须有注入模式选择');
  for (const label of ['本机扫描', '扫描本机配置', '导入选中项', '注入模式', '可导入', '已纳管', '宿主已挂载冲突', 'DSH 会话级 MCP', 'DSH 工作区 .mcp.json', 'DSH 运行时已挂载']) {
    assert.ok(uiHtml.includes('"' + label + '"'), 'UI 英文词典缺少: ' + label);
  }
});

test('hardening: 短空格凭据脱敏、TOML 子表、YAML 转义/空注释、slug 去重与事件/Smart 名单', async () => {
  // P1: 空格分隔的短凭据与 Bearer token 均不得泄露
  const preview = scan.redactCommandPreview('npx', ['-y', '@acme/mcp', '--api-key', 'short123', 'Bearer shorttok', '--token=abc123']);
  assert.equal(preview.includes('short123'), false, '空格分隔短 --api-key 不得泄露: ' + preview);
  assert.equal(preview.includes('shorttok'), false, '空格分隔 Bearer 短令牌不得泄露: ' + preview);
  assert.equal(preview.includes('abc123'), false, '等号连接短令牌不得泄露: ' + preview);
  assert.match(preview, /--api-key \*\*\*/);
  assert.match(preview, /Bearer \*\*\*/);
  assert.match(preview, /--token=\*\*\*/);
  assert.equal(scan.redactCommandPreview('python', ['/opt/h3/server.py', '--port', '7777']), 'python /opt/h3/server.py --port 7777');

  // P2: selectExternalCandidates 按 slug serverName 去重，且显式非空全空白 items 不回退全量导入
  const dupPool = [
    { sourceId: 's1', name: 'My Server', serverName: 'my-server', transport: 'stdio', command: 'node', importable: true },
    { sourceId: 's2', name: 'my_server', serverName: 'my-server', transport: 'stdio', command: 'node', importable: true },
  ];
  const deduped = scan.selectExternalCandidates(dupPool, []);
  assert.equal(deduped.selected.length, 1);
  assert.deepEqual(deduped.skipped.map((x) => x.reason), ['duplicate-name']);

  const blankItems = scan.selectExternalCandidates(dupPool, ['', { name: '  ' }]);
  assert.equal(blankItems.selected.length, 0, '全空白 items 不得回退导入全部');
  assert.equal(blankItems.skipped.length, 2);

  // P2: Codex TOML 子表 [mcp_servers.foo.env] / [mcp_servers.foo.headers]
  const toml = scan.extractCodexTomlServers([
    '[mcp_servers.foo]',
    'command = "node"',
    '[mcp_servers.foo.env]',
    'API_KEY = "subtable-secret"',
    '[mcp_servers.bar]',
    'url = "https://example.com/mcp"',
    '[mcp_servers.bar.headers]',
    '"X-Auth" = "hdr-secret"',
  ].join('\n'));
  assert.deepEqual(Object.keys(toml).sort(), ['bar', 'foo']);
  assert.deepEqual(toml.foo.env, { API_KEY: 'subtable-secret' });
  assert.deepEqual(toml.bar.headers, { 'X-Auth': 'hdr-secret' });

  // P2: 内置 YAML 子集解析器（含 \" 转义、注释行与空注释文件）
  const yamlSample = [
    '- id: esc-1',
    '  name: "@deepseek-ai/dsh-mcp-client"',
    '  config:',
    '    serverName: esc-srv',
    '    command: "node"',
    '    args: ["a \\"quoted\\" # not comment", "b"]',
  ].join('\n');
  const rows = scan.parsePatchEntries(yamlSample, { parse: scan.parseYamlSubset });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].config.args, ['a "quoted" # not comment', 'b']);
  assert.deepEqual(scan.parsePatchEntries('# only comment\n\n', { parse: scan.parseYamlSubset }), []);

  // P2: Windows 下注入隔离 homedir 不应读取宿主机 %APPDATA%
  const targets = scan.scanHostTargets('C:/tmp/isolated-home', 'win32');
  assert.ok(targets.every((entry) => entry.file.startsWith('C:/tmp/isolated-home/')));

  // P2: StatusEventHub 默认事件映射 & Smart 管理工具黑名单
  const { observeStatusEvents } = await import('../lib/status-events.js');
  const seenEvents = [];
  const wrappedApi = observeStatusEvents(
    { async importExternalMcp() { return { ok: true }; } },
    { publish(type) { seenEvents.push(type); } },
  );
  await wrappedApi.importExternalMcp({});
  assert.deepEqual(seenEvents, ['connections']);

  const { MCP_CONNECTOR_MANAGEMENT_NAMES } = await import('../lib/tools.js');
  assert.ok(MCP_CONNECTOR_MANAGEMENT_NAMES.includes('mcp_connector_sync_external'));
});
