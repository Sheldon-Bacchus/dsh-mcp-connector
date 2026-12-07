import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, createSessionToolInjectionController } from '../lib/session-injection.js';
import { createSessionToolGrantsController } from '../lib/session-tool-grants.js';
import { MCP_DOMAIN_GROUPS, expandTargets, registerSlashMcp } from '../lib/slash-mcp.js';
import { registerTools } from '../lib/tools.js';

function createHarness({ records, toolNames, admitImpl, visibleFn, allowedFn, ensureProvisioned, releaseIfIdle, isDormant, releasingReason, noteTurnActivity, workspaceIdForAgent, withGrants = false }) {
  const registeredCommands = new Map();
  const registeredRoutes = new Map();
  const guards = [];
  const restrictions = new Map();

  const agent = {
    id: 'sess_1',
    ctx: {
      tools: {
        restrict({ deny }) {
          restrictions.set('sess_1', deny);
          return () => restrictions.delete('sess_1');
        },
      },
    },
  };

  const agentsSvc = {
    list: () => [agent],
    get: (id) => (id === agent.id ? agent : undefined),
  };

  const toolsSvc = {
    definitions: () => toolNames.map((name) => ({ name })),
    guard: (fn) => {
      guards.push(fn);
      return () => {};
    },
    restrict: ({ deny }) => {
      restrictions.set('host', deny);
      return () => restrictions.delete('host');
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
    admit: admitImpl ?? (() => ({ peer: { id: 'p1', principal: { kind: 'owner' } } })),
  };

  const services = {
    agents: agentsSvc,
    commands: commandsSvc,
    webServer: webServerSvc,
    connection: connectionSvc,
    tools: toolsSvc,
  };

  const ctx = {
    tools: toolsSvc,
    on: () => () => {},
    inject(deps, cb) {
      const scope = {
        effect: (fn) => fn(),
        on: () => () => {},
      };
      for (const dep of deps) scope[dep] = services[dep];
      cb(scope);
      return () => {};
    },
  };

  let sessionToolGrants = null;
  let sessionInjection;
  if (withGrants) {
    sessionToolGrants = createSessionToolGrantsController(ctx, {
      getRecords: () => records,
      workspaceIdForAgent: workspaceIdForAgent ?? (() => 'ws_default'),
      isRecordVisible: visibleFn ?? (() => true),
      isToolAllowed: allowedFn ?? (() => true),
      isExternallyActive: (targetAgent, publicName) => sessionInjection?.inspect(publicName, targetAgent)?.active === true,
      onChange: () => sessionInjection?.refresh(),
      manageRestriction: false,
    });
  }

  sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent,
    isRecordVisible: visibleFn ?? (() => true),
    isToolAllowed: allowedFn ?? (() => true),
    isExternallyActive: sessionToolGrants
      ? (targetAgent, publicName) => sessionToolGrants.isGranted(targetAgent, publicName)
      : undefined,
  });
  sessionToolGrants?.mountAgents({ agents: agentsSvc, on: () => () => {} });
  sessionInjection.mountAgents({ agents: agentsSvc, on: () => () => {} });

  registerSlashMcp(ctx, {
    getRecords: () => records,
    sessionInjection,
    sessionToolGrants,
    isRecordVisible: visibleFn ?? (() => true),
    isToolAllowed: allowedFn ?? (() => true),
    ensureProvisioned,
    releaseIfIdle,
    isDormant,
    releasingReason,
    noteTurnActivity,
  });

  return {
    agent,
    sessionInjection,
    sessionToolGrants,
    restrictions,
    command: () => registeredCommands.get('mcp'),
    catalogRoute: () => registeredRoutes.get('/mcp-connector/slash-catalog'),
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

test('expandTargets expands all 5 @领域 aliases and deduplicates preserving order', () => {
  assert.equal(MCP_DOMAIN_GROUPS.length, 5);
  assert.deepEqual(expandTargets('@影视 tmdb dramaclaw'), ['tmdb', 'qmd', 'framethrower', 'dramaclaw']);
  assert.deepEqual(expandTargets(['@科研', '@编程', 'pubmed']), ['pubmed', 'rcsb', 'biomcp', 'repomix', 'gitnexus']);
  assert.deepEqual(expandTargets('@爬虫 @媒体'), ['crawl4ai', 'scrapling', 'rsshub', 'yt-dlp', 'asset-browser']);
});

test('/mcp lists groups and statuses, activates with per-server failure isolation, and drops', async () => {
  const records = [
    { key: 'json-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
    { key: 'json-qmd', serverName: 'qmd', name: 'QMD', injectionMode: 'always', enabled: true },
    { key: 'json-dramaclaw', serverName: 'dramaclaw', name: 'DramaClaw', injectionMode: 'session', enabled: true },
    { key: 'json-disabled', serverName: 'disabled-srv', name: 'Disabled', injectionMode: 'session', enabled: false },
  ];
  // Notice framethrower has no record, qmd is always, tmdb has 2 tools (1 denied by governance), dramaclaw has 1 tool
  const toolNames = [
    'mcp__tmdb__search',
    'mcp__tmdb__secret_admin',
    'mcp__qmd__query',
    'mcp__dramaclaw__story',
  ];

  const h = createHarness({
    records,
    toolNames,
    allowedFn: (name) => name !== 'mcp__tmdb__secret_admin',
  });
  const cmd = h.command();
  assert.ok(cmd, '/mcp command should be registered');
  assert.ok(cmd.input?.hint, 'command must define input.hint for DSH composer');

  // 1. /mcp status listing
  const listRes = await cmd.handler({ rawInput: '', agent: h.agent });
  assert.equal(listRes.kind, 'success');
  assert.match(listRes.text, /@影视/);
  assert.match(listRes.text, /\[会话·未开\] tmdb/);
  assert.match(listRes.text, /\[自动注入\] qmd/);
  assert.doesNotMatch(listRes.text, /disabled-srv/);

  // 2. /mcp @影视: tmdb activates (1 allowed tool), qmd skipped (always), framethrower fails (isolated), dramaclaw still activates!
  const actRes = await cmd.handler({ rawInput: '@影视', agent: h.agent });
  assert.equal(actRes.kind, 'success');
  assert.match(actRes.text, /已为当前会话激活（本会话有效，重启后重置；单工具授权另有持久存储，\/mcp drop 可撤销）：tmdb\(1工具\)、dramaclaw\(1工具\)/);
  assert.match(actRes.text, /由自动注入管理，无需手动激活：qmd/);
  assert.match(actRes.text, /未找到连接：framethrower/);

  const activeItems = h.sessionInjection.status(h.agent).active;
  assert.deepEqual(activeItems.map((a) => a.publicName), ['mcp__dramaclaw__story', 'mcp__tmdb__search']);
  assert.deepEqual(activeItems.map((a) => a.expiresAt), [null, null]);

  // Listing now shows [会话·已开 1/1]
  const listAfter = await cmd.handler({ rawInput: '', agent: h.agent });
  assert.match(listAfter.text, /\[会话·已开 1\/1\] tmdb/);
  assert.match(listAfter.text, /\[会话·已开 1\/1\] dramaclaw/);

  // 3. /mcp drop tmdb
  const dropOne = await cmd.handler({ rawInput: 'drop tmdb', agent: h.agent });
  assert.equal(dropOne.kind, 'success');
  assert.match(dropOne.text, /已撤销当前会话 MCP 激活：tmdb（剩余 1 个工具）/);

  // 4. /mcp drop (all remaining)
  const dropAll = await cmd.handler({ rawInput: 'drop', agent: h.agent });
  assert.equal(dropAll.kind, 'success');
  assert.match(dropAll.text, /已撤销当前会话的 MCP 会话激活（剩余 0 个工具）/);
  assert.equal(h.sessionInjection.status(h.agent).activeCount, 0);

  // 5. Host-prefixed rawInput ("/mcp", "/mcp @影视", "/mcp drop tmdb", "/mcp drop")
  const prefixedList = await cmd.handler({ rawInput: '/mcp', agent: h.agent });
  assert.equal(prefixedList.kind, 'success');
  assert.match(prefixedList.text, /\[会话·未开\] tmdb/);

  const prefixedAct = await cmd.handler({ rawInput: '/mcp @影视', agent: h.agent });
  assert.equal(prefixedAct.kind, 'success');
  assert.match(prefixedAct.text, /已为当前会话激活（本会话有效，重启后重置；单工具授权另有持久存储，\/mcp drop 可撤销）：tmdb\(1工具\)、dramaclaw\(1工具\)/);

  const prefixedDropOne = await cmd.handler({ rawInput: '/mcp drop tmdb', agent: h.agent });
  assert.equal(prefixedDropOne.kind, 'success');
  assert.match(prefixedDropOne.text, /已撤销当前会话 MCP 激活：tmdb（剩余 1 个工具）/);

  const prefixedDropAll = await cmd.handler({ rawInput: '/mcp drop', agent: h.agent });
  assert.equal(prefixedDropAll.kind, 'success');
  assert.match(prefixedDropAll.text, /已撤销当前会话的 MCP 会话激活（剩余 0 个工具）/);
});

test('/mcp-connector/slash-catalog enforces owner auth and strictly sanitizes credentials', async () => {
  const records = [
    {
      key: 'json-tmdb',
      serverName: 'tmdb',
      name: 'TMDB',
      injectionMode: 'session',
      enabled: true,
      command: '/usr/bin/python3',
      args: ['/secret/path/server.py', '--api-key=SUPER_SECRET_ARG'],
      env: { TMDB_API_KEY: 'SECRET_ENV_TOKEN' },
      headers: { Authorization: 'Bearer SECRET_HEADER_TOKEN' },
      url: 'https://secret.internal.example/mcp',
      token: 'SECRET_TOKEN_FIELD',
      cwd: '/home/secret/cwd',
    },
    {
      key: 'json-repomix',
      serverName: 'repomix',
      name: 'Repomix',
      injectionMode: 'always',
      enabled: true,
    },
  ];
  const toolNames = ['mcp__tmdb__search', 'mcp__tmdb__detail', 'mcp__repomix__pack'];

  let currentAdmission = { rejection: 401 };
  const h = createHarness({
    records,
    toolNames,
    admitImpl: () => currentAdmission,
  });
  const route = h.catalogRoute();
  assert.ok(route, 'slash-catalog route should be registered');

  // 1. Unauthenticated -> 401
  const res401 = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, res401);
  assert.equal(res401.state.status, 401);

  // 2. Non-owner principal -> 403
  currentAdmission = { peer: { id: 'p2', principal: { kind: 'guest' } } };
  const res403 = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, res403);
  assert.equal(res403.state.status, 403);

  // 3. Owner principal + POST -> 405
  currentAdmission = { peer: { id: 'p1', principal: { kind: 'owner' } } };
  const res405 = mockRes();
  await route.handler({ method: 'POST', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, res405);
  assert.equal(res405.state.status, 405);

  // 4. Owner principal + GET -> 200 sanitized catalog
  await h.command().handler({ rawInput: 'tmdb', agent: h.agent });
  const res200 = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, res200);
  assert.equal(res200.state.status, 200);

  const payload = JSON.parse(res200.state.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, 'sess_1');
  assert.equal(payload.workspaceId, null);
  assert.equal(payload.groups.length, 5);
  assert.equal(payload.servers.length, 2);

  assert.deepEqual(payload.servers[0], {
    connectionKey: 'json-tmdb',
    serverName: 'tmdb',
    name: 'TMDB',
    injectionMode: 'session',
    enabled: true,
    domainGroups: ['@影视'],
    scope: { global: true, projects: [], label: '全局' },
    activeToolCount: 2,
    totalToolCount: 2,
    tools: [
      { publicName: 'mcp__tmdb__detail', toolName: 'detail', status: 'session_active' },
      { publicName: 'mcp__tmdb__search', toolName: 'search', status: 'session_active' },
    ],
  });
  assert.deepEqual(payload.servers[1], {
    connectionKey: 'json-repomix',
    serverName: 'repomix',
    name: 'Repomix',
    injectionMode: 'always',
    enabled: true,
    domainGroups: ['@编程'],
    scope: { global: true, projects: [], label: '全局' },
    activeToolCount: 1,
    totalToolCount: 1,
    tools: [
      { publicName: 'mcp__repomix__pack', toolName: 'pack', status: 'available' },
    ],
  });

  // Zero credential / path leakage anywhere in serialized response
  for (const forbidden of [
    'command',
    'args',
    'env',
    'headers',
    'url',
    'token',
    'cwd',
    'SECRET_ENV_TOKEN',
    'SECRET_HEADER_TOKEN',
    'SECRET_TOKEN_FIELD',
    'SUPER_SECRET_ARG',
    'secret.internal.example',
  ]) {
    assert.ok(!res200.state.body.includes(forbidden), `response leaked "${forbidden}"`);
  }
});

test('/mcp lazy-spawn shows [会话·休眠], spawns @影视 concurrently with failure isolation, and triggers releaseIfIdle on drop', async () => {
  const records = [
    { key: 'json-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
    { key: 'json-qmd', serverName: 'qmd', name: 'QMD', injectionMode: 'always', enabled: true },
    { key: 'json-framethrower', serverName: 'framethrower', name: 'FrameThrower', injectionMode: 'session', enabled: true },
    { key: 'json-dramaclaw', serverName: 'dramaclaw', name: 'DramaClaw', injectionMode: 'session', enabled: true },
  ];
  const toolNames = ['mcp__qmd__query'];
  const dormantKeys = new Set(['json-tmdb', 'json-framethrower', 'json-dramaclaw']);
  const provisionedKeys = [];
  const releasedKeys = [];

  const h = createHarness({
    records,
    toolNames,
    isDormant: (r) => r.injectionMode === 'session' && dormantKeys.has(r.key),
    ensureProvisioned: async (r) => {
      provisionedKeys.push(r.key);
      if (r.serverName === 'framethrower') throw new Error('spawn timeout');
      dormantKeys.delete(r.key);
      if (r.serverName === 'tmdb') toolNames.push('mcp__tmdb__search', 'mcp__tmdb__detail');
      if (r.serverName === 'dramaclaw') toolNames.push('mcp__dramaclaw__story');
      return { provisioned: true, toolCount: r.serverName === 'tmdb' ? 2 : 1 };
    },
    releaseIfIdle: async (r) => {
      releasedKeys.push(r.key);
      return { released: false, scheduled: true, refCount: 0 };
    },
  });

  const cmd = h.command();

  // 1. /mcp shows [会话·休眠] for dormant session servers
  const listBefore = await cmd.handler({ rawInput: '/mcp', agent: h.agent });
  assert.equal(listBefore.kind, 'success');
  assert.match(listBefore.text, /\[会话·休眠\] tmdb/);
  assert.match(listBefore.text, /\[会话·休眠\] dramaclaw/);
  assert.match(listBefore.text, /\[自动注入\] qmd/);

  // 2. /mcp-connector/slash-catalog includes sanitized boolean dormant field
  const resCatalog = mockRes();
  await h.catalogRoute().handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, resCatalog);
  assert.equal(resCatalog.state.status, 200);
  const catalog = JSON.parse(resCatalog.state.body);
  assert.equal(catalog.servers.find((s) => s.serverName === 'tmdb').dormant, true);
  assert.equal(catalog.servers.find((s) => s.serverName === 'qmd').dormant, false);

  // 3. /mcp @影视 provisions tmdb, framethrower (fails), dramaclaw concurrently and activates healthy ones
  const actRes = await cmd.handler({ rawInput: '/mcp @影视', agent: h.agent });
  assert.equal(actRes.kind, 'success');
  assert.deepEqual(provisionedKeys.sort(), ['json-dramaclaw', 'json-framethrower', 'json-tmdb']);
  assert.match(actRes.text, /已为当前会话激活（本会话有效，重启后重置；单工具授权另有持久存储，\/mcp drop 可撤销）：tmdb\(2工具\)、dramaclaw\(1工具\)/);
  assert.match(actRes.text, /由自动注入管理，无需手动激活：qmd/);
  assert.match(actRes.text, /失败：framethrower\(拉起失败: spawn timeout\)/);

  // 4. /mcp drop tmdb triggers releaseIfIdle for json-tmdb
  const dropOne = await cmd.handler({ rawInput: '/mcp drop tmdb', agent: h.agent });
  assert.equal(dropOne.kind, 'success');
  assert.deepEqual(releasedKeys, ['json-tmdb']);

  // 5. /mcp drop triggers releaseIfIdle for remaining active session server (dramaclaw)
  const dropAll = await cmd.handler({ rawInput: '/mcp drop', agent: h.agent });
  assert.equal(dropAll.kind, 'success');
  assert.deepEqual(releasedKeys, ['json-tmdb', 'json-dramaclaw']);
});

test('/mcp <server> 唤醒被空闲 TTL 回收的 always 连接，并如实说明已唤醒', async () => {
  const records = [
    { key: 'json-qmd', serverName: 'qmd', name: 'QMD', injectionMode: 'always', enabled: true },
    { key: 'json-repomix', serverName: 'repomix', name: 'Repomix', injectionMode: 'always', enabled: true },
  ];
  const toolNames = ['mcp__repomix__pack'];
  const dormantKeys = new Set(['json-qmd']);
  const provisionedKeys = [];
  const h = createHarness({
    records,
    toolNames,
    isDormant: (r) => dormantKeys.has(r.key),
    ensureProvisioned: async (r) => {
      provisionedKeys.push(r.key);
      dormantKeys.delete(r.key);
      toolNames.push(`mcp__${r.serverName}__query`);
      return { provisioned: true, toolCount: 1 };
    },
  });

  // 列表把「空闲回收的 always」和常驻 always 区分开
  const list = await h.command().handler({ rawInput: '/mcp', agent: h.agent });
  assert.match(list.text, /\[自动注入·休眠\] qmd/);
  assert.match(list.text, /\[自动注入\] repomix/);

  const res = await h.command().handler({ rawInput: '/mcp qmd', agent: h.agent });
  assert.equal(res.kind, 'success');
  assert.deepEqual(provisionedKeys, ['json-qmd']);
  assert.match(res.text, /已唤醒休眠的自动注入连接.*qmd/);
  assert.doesNotMatch(res.text, /失败：/);
  assert.equal(dormantKeys.has('json-qmd'), false);

  // 非休眠的 always 目标不得触发重复 ensureProvisioned
  const resLiveAlways = await h.command().handler({ rawInput: '/mcp repomix', agent: h.agent });
  assert.equal(resLiveAlways.kind, 'success');
  assert.deepEqual(provisionedKeys, ['json-qmd']);
  assert.match(resLiveAlways.text, /由自动注入管理，无需手动激活：repomix/);
});

test('/mcp <server> wakes always and session connections whose disable is in flight (releasingReason non-null before dormant)', async () => {
  const records = [
    { key: 'json-qmd', serverName: 'qmd', name: 'QMD', injectionMode: 'always', enabled: true },
    { key: 'json-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
    { key: 'json-live', serverName: 'live', name: 'Live', injectionMode: 'always', enabled: true },
  ];
  const toolNames = ['mcp__qmd__query', 'mcp__tmdb__search', 'mcp__live__ping'];
  const releasing = new Map([['json-qmd', 'idle-ttl'], ['json-tmdb', 'idle']]);
  const wokenKeys = [];
  const notedKeys = [];
  const h = createHarness({
    records,
    toolNames,
    isDormant: () => false,
    releasingReason: (r) => releasing.get(r.key) ?? null,
    noteTurnActivity: (r) => { notedKeys.push(r.key); },
    ensureProvisioned: async (r) => {
      wokenKeys.push(r.key);
      releasing.delete(r.key);
      return { provisioned: true, toolCount: 1 };
    },
  });

  const resAlways = await h.command().handler({ rawInput: '/mcp qmd', agent: h.agent });
  assert.equal(resAlways.kind, 'success');
  assert.match(resAlways.text, /已唤醒休眠的自动注入连接.*qmd/);
  assert.doesNotMatch(resAlways.text, /无需手动激活/);

  const resSession = await h.command().handler({ rawInput: '/mcp tmdb', agent: h.agent });
  assert.equal(resSession.kind, 'success');
  assert.match(resSession.text, /已为当前会话激活.*tmdb/);

  const resLive = await h.command().handler({ rawInput: '/mcp live', agent: h.agent });
  assert.equal(resLive.kind, 'success');
  assert.match(resLive.text, /由自动注入管理，无需手动激活：live/);

  assert.deepEqual(wokenKeys, ['json-qmd', 'json-tmdb']);
  assert.deepEqual(notedKeys, ['json-live']);
});

test('/mcp <server> retries superseded wake and never falsely reports alwaysManaged if preempted', async () => {
  const records = [
    { key: 'json-qmd', serverName: 'qmd', name: 'QMD', injectionMode: 'always', enabled: true },
    { key: 'json-stuck', serverName: 'stuck', name: 'Stuck', injectionMode: 'always', enabled: true },
  ];
  const toolNames = [];
  let qmdCalls = 0;
  const h = createHarness({
    records,
    toolNames,
    isDormant: () => true,
    ensureProvisioned: async (r) => {
      if (r.key === 'json-qmd') {
        qmdCalls += 1;
        if (qmdCalls === 1) return { provisioned: false, toolCount: 0, superseded: true };
        toolNames.push('mcp__qmd__query');
        return { provisioned: true, toolCount: 1 };
      }
      return { provisioned: false, toolCount: 0, superseded: true };
    },
  });

  const resOk = await h.command().handler({ rawInput: '/mcp qmd', agent: h.agent });
  assert.equal(resOk.kind, 'success');
  assert.equal(qmdCalls, 2);
  assert.match(resOk.text, /已唤醒休眠的自动注入连接.*qmd/);
  assert.doesNotMatch(resOk.text, /无需手动激活/);

  const resStuck = await h.command().handler({ rawInput: '/mcp stuck', agent: h.agent });
  assert.equal(resStuck.kind, 'error');
  assert.match(resStuck.text, /stuck\(唤醒被并发重配抢占/);
  assert.doesNotMatch(resStuck.text, /无需手动激活/);

  // Even if residual tools are still present in toolNames when ensureProvisioned returns skipped (ineligible/disabled),
  // /mcp must NOT report woken / alwaysManaged.
  const resIneligible = await (async () => {
    const h2 = createHarness({
      records: [{ key: 'json-gone', serverName: 'gone', name: 'Gone', injectionMode: 'always', enabled: true }],
      toolNames: ['mcp__gone__residual'],
      isDormant: () => true,
      ensureProvisioned: async () => ({ provisioned: false, toolCount: 0, skipped: true, reason: 'ineligible' }),
    });
    return h2.command().handler({ rawInput: '/mcp gone', agent: h2.agent });
  })();
  assert.equal(resIneligible.kind, 'error');
  assert.match(resIneligible.text, /gone\(连接已停用或已离开可见工作区\)/);
  assert.doesNotMatch(resIneligible.text, /已唤醒|无需手动激活/);
});

test('/mcp-connector/slash-catalog fails closed when sessionId is missing or unresolved, and reports tool statuses', async () => {
  const records = [
    { key: 'json-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
    { key: 'json-repomix', serverName: 'repomix', name: 'Repomix', injectionMode: 'always', enabled: true },
  ];
  const toolNames = ['mcp__tmdb__search', 'mcp__tmdb__detail', 'mcp__tmdb__denied', 'mcp__repomix__pack'];
  const h = createHarness({
    records,
    toolNames,
    allowedFn: (name) => name !== 'mcp__tmdb__denied',
    withGrants: true,
  });
  const route = h.catalogRoute();

  // Missing sessionId -> 400 fail-closed with 0 servers
  const resMissing = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog' }, resMissing);
  assert.equal(resMissing.state.status, 400);
  const missingPayload = JSON.parse(resMissing.state.body);
  assert.equal(missingPayload.ok, false);
  assert.equal(missingPayload.code, 'SESSION_UNAVAILABLE');
  assert.deepEqual(missingPayload.servers, []);
  assert.deepEqual(missingPayload.groups, []);

  // Unknown sessionId -> 404 fail-closed with 0 servers
  const resUnknown = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=nonexistent' }, resUnknown);
  assert.equal(resUnknown.state.status, 404);
  const unknownPayload = JSON.parse(resUnknown.state.body);
  assert.equal(unknownPayload.ok, false);
  assert.equal(unknownPayload.code, 'SESSION_UNAVAILABLE');
  assert.equal(unknownPayload.sessionId, 'nonexistent');
  assert.deepEqual(unknownPayload.servers, []);

  // Grant one single tool via sessionToolGrants -> catalog distinguishes session_granted vs enableable vs available
  await h.sessionToolGrants.grant(h.agent, { connectionKey: 'json-tmdb', publicName: 'mcp__tmdb__search' });
  const resOk = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, resOk);
  assert.equal(resOk.state.status, 200);
  const okPayload = JSON.parse(resOk.state.body);
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.servers[0].activeToolCount, 1);
  assert.equal(okPayload.servers[0].totalToolCount, 2);
  assert.deepEqual(okPayload.servers[0].tools, [
    { publicName: 'mcp__tmdb__detail', toolName: 'detail', status: 'enableable' },
    { publicName: 'mcp__tmdb__search', toolName: 'search', status: 'session_granted' },
  ]);
  assert.deepEqual(okPayload.servers[1].tools, [
    { publicName: 'mcp__repomix__pack', toolName: 'pack', status: 'available' },
  ]);
});

test('/mcp reports initialized 0-tool stdio server as ready instead of failure', async () => {
  const records = [
    { key: 'json-empty', serverName: 'empty-srv', name: 'Empty MCP', transport: 'stdio', injectionMode: 'session', enabled: true },
  ];
  const toolNames = [];
  const h = createHarness({
    records,
    toolNames,
    isDormant: () => true,
    ensureProvisioned: async () => ({ provisioned: true, toolCount: 0, initialized: true }),
  });

  const res = await h.command().handler({ rawInput: '/mcp empty-srv', agent: h.agent });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /已就绪（可用但无工具）：empty-srv\(无工具\)/);
});

test('sessionInjection defaults to persistent (expiresAt === null, status: session_active) while explicit numeric ttlMinutes remains supported', async () => {
  assert.equal(DEFAULT_SESSION_TOOL_TTL_MINUTES, null);
  const records = [
    { key: 'json-tmdb', serverName: 'tmdb', name: 'TMDB', injectionMode: 'session', enabled: true },
  ];
  const toolNames = ['mcp__tmdb__search', 'mcp__tmdb__detail'];
  const h = createHarness({ records, toolNames });
  const route = h.catalogRoute();

  // Omitted ttlMinutes -> persistent (expiresAt === null, status === 'session_active')
  const planDefault = h.sessionInjection.previewActivation(h.agent, {
    connectionKey: 'json-tmdb',
    publicNames: ['mcp__tmdb__search'],
  });
  assert.equal(planDefault.ttlMinutes, null);
  assert.equal(planDefault.expiresAt, null);

  const actDefault = h.sessionInjection.activate(h.agent, {
    connectionKey: 'json-tmdb',
    publicNames: ['mcp__tmdb__search'],
    expectedRevision: planDefault.baseRevision,
    confirmed: true,
  });
  assert.equal(actDefault.active[0].expiresAt, null);

  // Explicit numeric ttlMinutes -> timed expiry (status === 'session_ttl')
  const planTimed = h.sessionInjection.previewActivation(h.agent, {
    connectionKey: 'json-tmdb',
    publicNames: ['mcp__tmdb__detail'],
    ttlMinutes: 30,
  });
  assert.equal(planTimed.ttlMinutes, 30);
  assert.equal(typeof planTimed.expiresAt, 'number');

  const actTimed = h.sessionInjection.activate(h.agent, {
    connectionKey: 'json-tmdb',
    publicNames: ['mcp__tmdb__detail'],
    ttlMinutes: 30,
    expectedRevision: planTimed.baseRevision,
    confirmed: true,
  });
  const detailItem = actTimed.active.find((item) => item.publicName === 'mcp__tmdb__detail');
  assert.equal(typeof detailItem.expiresAt, 'number');

  const resCat = mockRes();
  await route.handler({ method: 'GET', url: '/mcp-connector/slash-catalog?sessionId=sess_1' }, resCat);
  assert.equal(resCat.state.status, 200);
  const catBody = JSON.parse(resCat.state.body);
  assert.equal(catBody.servers[0].activeToolCount, 2);
  assert.deepEqual(catBody.servers[0].tools, [
    { publicName: 'mcp__tmdb__detail', toolName: 'detail', status: 'session_ttl' },
    { publicName: 'mcp__tmdb__search', toolName: 'search', status: 'session_active' },
  ]);

  // mcp_connector_session_tools output renderer handles expiresAt === null without 1970 ISO date crash
  const registered = new Map();
  registerTools(
    { tools: { register: (def) => { registered.set(def.name, def); return () => {}; } } },
    { sessionTools: async () => ({ ok: true }) },
  );
  const sessionTool = registered.get('mcp_connector_session_tools');
  assert.ok(sessionTool);
  assert.match(sessionTool.parameters.properties.ttlMinutes.description, /本会话有效（重启后重置）/);

  const renderedStatus = sessionTool.output.render(
    { action: 'status' },
    { ok: true, message: 'ok', detail: actTimed },
  ).map((c) => c.text).join('\n');
  assert.match(renderedStatus, /已激活 mcp__tmdb__search · 本会话有效（重启后重置）/);
  assert.doesNotMatch(renderedStatus, /1970-01-01/);
  assert.match(renderedStatus, /已激活 mcp__tmdb__detail · 到期 \d{4}-\d{2}-\d{2}T/);

  const renderedPreview = sessionTool.output.render(
    { action: 'preview-activate' },
    { ok: true, message: 'preview', detail: planDefault },
  ).map((c) => c.text).join('\n');
  assert.doesNotMatch(renderedPreview, /"ttlMinutes":null/);
});
