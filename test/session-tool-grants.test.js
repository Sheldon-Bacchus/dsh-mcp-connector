import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import {
  createSessionToolGrantsController,
  registerSessionToolGrantRoutes,
} from '../lib/session-tool-grants.js';
import { registerSlashMcp } from '../lib/slash-mcp.js';

function makeAgent(id, workspaceId, { sessionId = id, header = {}, isSubagent = false, isFork = false, restrictions } = {}) {
  return {
    id,
    workspaceId,
    isSubagent,
    isFork,
    session: {
      id: sessionId,
      header: { ...header },
    },
    ctx: {
      tools: {
        restrict({ deny }) {
          restrictions.set(id, [...deny]);
          return () => restrictions.delete(id);
        },
      },
    },
  };
}

function mockReq(method, url, body, headerOverrides = {}) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  const headers = {
    host: '127.0.0.1:51213',
    'content-type': 'application/json; charset=utf-8',
    'sec-fetch-site': 'same-origin',
    ...headerOverrides,
  };
  for (const key of Object.keys(headers)) {
    if (headers[key] === undefined || headers[key] === null) delete headers[key];
  }
  stream.headers = headers;
  return stream;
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

function createHarness({
  dataDir,
  records,
  toolNames,
  initialAgents = [],
  bindings = new Map(),
  deniedTools = new Set(),
  nowImpl,
  admitImpl,
  isDormant,
  isToolAlwaysOn,
  storageFile,
  onChangeImpl,
} = {}) {
  const restrictions = new Map();
  const guards = [];
  const registeredRoutes = new Map();
  const registeredCommands = new Map();
  const listeners = new Map();

  let currentNow = 1_700_000_000_000;
  const now = nowImpl ?? (() => currentNow);

  const agents = [...initialAgents];
  const emit = (event, payload) => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };

  const agentsSvc = {
    list: () => [...agents],
    get: (id) => agents.find((a) => a.id === id),
  };

  const toolsSvc = {
    definitions: () => toolNames.map((name) => ({ name })),
    guard: (fn) => {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx >= 0) guards.splice(idx, 1);
      };
    },
    restrict: ({ deny }) => {
      restrictions.set('host', [...deny]);
      return () => restrictions.delete('host');
    },
  };

  const agentCtx = {
    agents: agentsSvc,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
  };

  const webServerSvc = {
    register(route) {
      registeredRoutes.set(route.path, route);
      return () => registeredRoutes.delete(route.path);
    },
  };

  const commandsSvc = {
    register(def) {
      registeredCommands.set(def.name, def);
      return () => registeredCommands.delete(def.name);
    },
  };

  const connectionSvc = {
    admit: admitImpl ?? (() => ({ peer: { id: 'owner-1', principal: { kind: 'owner' } } })),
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
    on: agentCtx.on,
    inject(deps, cb) {
      const scope = {
        effect: (fn) => fn(),
        on: agentCtx.on,
      };
      for (const dep of deps) scope[dep] = services[dep];
      cb(scope);
      return () => {};
    },
  };

  const workspaceIdForAgent = (agent) => agent?.workspaceId;
  const isRecordVisible = (record, agent) => {
    const allowedWs = bindings.get(record.key);
    if (!allowedWs) return true;
    const ws = workspaceIdForAgent(agent);
    return allowedWs.has('*') || (Boolean(ws) && allowedWs.has(ws));
  };
  const isToolAllowed = (publicName, record) => {
    if (record?.enabled === false) return false;
    return !deniedTools.has(publicName);
  };

  let sessionInjection;
  const sessionToolGrants = createSessionToolGrantsController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent,
    isRecordVisible,
    isToolAllowed,
    isToolAlwaysOn: isToolAlwaysOn ?? (() => false),
    isExternallyActive: (agent, publicName) => sessionInjection?.inspect(publicName, agent)?.active === true,
    onChange: onChangeImpl ?? (() => sessionInjection?.refresh()),
    isDormant,
    manageRestriction: false,
    dataDir,
    storageFile,
    now,
  });

  sessionInjection = createSessionToolInjectionController(ctx, {
    getRecords: () => records,
    workspaceIdForAgent,
    isRecordVisible,
    isToolAllowed,
    isExternallyActive: (agent, publicName) => sessionToolGrants.isGranted(agent, publicName),
    now,
  });

  sessionToolGrants.mountAgents(agentCtx);
  sessionInjection.mountAgents(agentCtx);

  registerSlashMcp(ctx, {
    getRecords: () => records,
    sessionInjection,
    sessionToolGrants,
    isToolAlwaysOn: isToolAlwaysOn ?? (() => false),
    isRecordVisible,
    isToolAllowed,
  });
  registerSessionToolGrantRoutes(ctx, {
    sessionToolGrants,
  });

  const canCallTool = (agent, name) => {
    const deniedList = restrictions.get(agent.id) ?? [];
    if (deniedList.includes(name)) return { allowed: false, by: 'restrict' };
    for (const guard of guards) {
      const verdict = guard({ name, agent });
      if (verdict) return { allowed: false, by: 'guard', reason: verdict };
    }
    return { allowed: true };
  };

  return {
    agents,
    restrictions,
    guards,
    bindings,
    deniedTools,
    toolNames,
    sessionToolGrants,
    sessionInjection,
    emit,
    advanceTime: (ms) => { currentNow += ms; },
    addAgent: (agent) => {
      agents.push(agent);
      emit('agent/created', { agent });
      return agent;
    },
    canCallTool,
    route: (path) => registeredRoutes.get(path),
    command: () => registeredCommands.get('mcp'),
    dispose: () => {
      sessionToolGrants.dispose();
      sessionInjection.dispose();
    },
  };
}

test('single-tool persistent grant enables only one tool in same project+session, blocks sibling tool/session/project, persists without TTL, and revokes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-'));
  try {
    const records = [
      {
        key: 'conn-qcc',
        serverName: 'qcc',
        name: '企查查',
        injectionMode: 'session',
        enabled: true,
        token: 'SECRET_SHOULD_NOT_PERSIST',
        headers: { Authorization: 'Bearer SECRET_HEADER' },
        url: 'https://secret.example/mcp',
      },
      {
        key: 'conn-other-ws',
        serverName: 'manhua-only',
        name: 'Manhua Only',
        injectionMode: 'session',
        enabled: true,
      },
      {
        key: 'conn-always',
        serverName: 'repomix',
        name: 'Repomix',
        injectionMode: 'always',
        enabled: true,
      },
    ];
    const toolNames = [
      'mcp__qcc__search',
      'mcp__qcc__risk',
      'mcp__qcc__denied_admin',
      'mcp__manhua-only__draw',
      'mcp__repomix__pack',
    ];
    const bindings = new Map([
      ['conn-qcc', new Set(['ws_dsh'])],
      ['conn-other-ws', new Set(['ws_manhua'])],
      ['conn-always', new Set(['*'])],
    ]);
    const deniedTools = new Set(['mcp__qcc__denied_admin']);
    const h = createHarness({
      dataDir: dir,
      records,
      toolNames,
      bindings,
      deniedTools,
    });

    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    const s2 = makeAgent('s2', 'ws_dsh', { restrictions: h.restrictions });
    const sOther = makeAgent('s_other', 'ws_manhua', { restrictions: h.restrictions });
    h.addAgent(s1);
    h.addAgent(s2);
    h.addAgent(sOther);

    // 1. Before grant: all session tools are hidden & guard-blocked
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, false);
    assert.equal(h.canCallTool(s2, 'mcp__qcc__search').allowed, false);
    assert.equal(h.canCallTool(sOther, 'mcp__qcc__search').allowed, false);

    // 2. Grant ONE tool via HTTP route
    const resGrant = mockRes();
    await h.route('/mcp-connector/session-tool-grant').handler(
      mockReq('POST', '/mcp-connector/session-tool-grant', {
        sessionId: 's1',
        connectionKey: 'conn-qcc',
        publicName: 'mcp__qcc__search',
      }),
      resGrant,
    );
    assert.equal(resGrant.state.status, 200);
    const grantPayload = JSON.parse(resGrant.state.body);
    assert.equal(grantPayload.ok, true);
    assert.equal(grantPayload.grant.publicName, 'mcp__qcc__search');
    assert.equal(grantPayload.grant.workspaceId, 'ws_dsh');
    assert.equal(grantPayload.snapshotNote, '下一次请求生效');
    assert.equal(grantPayload.activeCount, 1);

    // 3. Only s1 gets mcp__qcc__search; sibling tool, sibling session, and foreign project stay denied!
    assert.deepEqual(h.canCallTool(s1, 'mcp__qcc__search'), { allowed: true });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, false);
    assert.equal(h.canCallTool(s2, 'mcp__qcc__search').allowed, false);
    assert.equal(h.canCallTool(sOther, 'mcp__qcc__search').allowed, false);

    // 4. slash-catalog reflects exact per-tool statuses for s1 vs s2 vs sOther
    const catS1 = mockRes();
    await h.route('/mcp-connector/slash-catalog').handler(mockReq('GET', '/mcp-connector/slash-catalog?sessionId=s1'), catS1);
    const catS1Json = JSON.parse(catS1.state.body);
    const qccS1 = catS1Json.servers.find((s) => s.connectionKey === 'conn-qcc');
    assert.equal(qccS1.activeToolCount, 1);
    assert.equal(qccS1.totalToolCount, 2);
    assert.deepEqual(qccS1.tools, [
      { publicName: 'mcp__qcc__risk', toolName: 'risk', status: 'enableable' },
      { publicName: 'mcp__qcc__search', toolName: 'search', status: 'session_granted' },
    ]);
    assert.equal(catS1Json.servers.some((s) => s.connectionKey === 'conn-other-ws'), false);

    const catS2 = mockRes();
    await h.route('/mcp-connector/slash-catalog').handler(mockReq('GET', '/mcp-connector/slash-catalog?sessionId=s2'), catS2);
    const qccS2 = JSON.parse(catS2.state.body).servers.find((s) => s.connectionKey === 'conn-qcc');
    assert.equal(qccS2.activeToolCount, 0);
    assert.equal(qccS2.tools.every((t) => t.status === 'enableable'), true);

    // 5. No TTL countdown: advance clock by 24 hours, grant remains valid!
    h.advanceTime(24 * 60 * 60 * 1000);
    h.sessionInjection.refresh();
    assert.deepEqual(h.canCallTool(s1, 'mcp__qcc__search'), { allowed: true });

    // 6. Persisted file contains no credentials/URLs/headers
    const storedText = readFileSync(join(dir, 'session-tool-grants.json'), 'utf8');
    assert.ok(storedText.includes('mcp__qcc__search'));
    assert.ok(!storedText.includes('SECRET_SHOULD_NOT_PERSIST'));
    assert.ok(!storedText.includes('SECRET_HEADER'));
    assert.ok(!storedText.includes('secret.example'));

    // 7. Foreign project cannot grant conn-qcc via HTTP
    const resForeign = mockRes();
    await h.route('/mcp-connector/session-tool-grant').handler(
      mockReq('POST', '/mcp-connector/session-tool-grant', {
        sessionId: 's_other',
        connectionKey: 'conn-qcc',
        publicName: 'mcp__qcc__search',
      }),
      resForeign,
    );
    assert.equal(resForeign.state.status, 403);
    assert.equal(JSON.parse(resForeign.state.body).code, 'SCOPE_DENIED');

    // 8. Explicit revoke immediately hides & blocks via both restrict and guard
    const resRevoke = mockRes();
    await h.route('/mcp-connector/session-tool-revoke').handler(
      mockReq('POST', '/mcp-connector/session-tool-revoke', {
        sessionId: 's1',
        connectionKey: 'conn-qcc',
        publicName: 'mcp__qcc__search',
      }),
      resRevoke,
    );
    assert.equal(resRevoke.state.status, 200);
    assert.deepEqual(JSON.parse(resRevoke.state.body), {
      ok: true,
      revoked: true,
      activeCount: 0,
      snapshotNote: '下一次请求生效',
    });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP endpoints enforce owner auth and reject batch, array, wildcard, disabled, and governance-denied grants', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-reject-'));
  try {
    let admission = { rejection: 401 };
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
      { key: 'conn-off', serverName: 'off', name: 'Off', injectionMode: 'session', enabled: false },
      { key: 'conn-always', serverName: 'always', name: 'Always', injectionMode: 'always', enabled: true },
    ];
    const toolNames = [
      'mcp__qcc__search',
      'mcp__qcc__denied_admin',
      'mcp__off__run',
      'mcp__always__ok',
    ];
    const h = createHarness({
      dataDir: dir,
      records,
      toolNames,
      deniedTools: new Set(['mcp__qcc__denied_admin']),
      admitImpl: () => admission,
    });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    // Auth checks
    for (const [path, method] of [
      ['/mcp-connector/session-tool-grant', 'POST'],
      ['/mcp-connector/session-tool-revoke', 'POST'],
      ['/mcp-connector/session-tool-grants?sessionId=s1', 'GET'],
    ]) {
      admission = { rejection: 401 };
      const r401 = mockRes();
      await h.route(path.split('?')[0]).handler(mockReq(method, path, method === 'POST' ? {} : undefined), r401);
      assert.equal(r401.state.status, 401);

      admission = { peer: { id: 'guest', principal: { kind: 'guest' } } };
      const r403 = mockRes();
      await h.route(path.split('?')[0]).handler(mockReq(method, path, method === 'POST' ? {} : undefined), r403);
      assert.equal(r403.state.status, 403);
    }

    admission = { peer: { id: 'owner', principal: { kind: 'owner' } } };
    const grantRoute = h.route('/mcp-connector/session-tool-grant');

    const badPayloads = [
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicNames: ['mcp__qcc__search'] }, code: 'BATCH_GRANT_FORBIDDEN' },
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicName: ['mcp__qcc__search'] }, code: 'BATCH_GRANT_FORBIDDEN' },
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__*' }, code: 'INVALID_PUBLIC_NAME' },
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search,mcp__qcc__risk' }, code: 'INVALID_PUBLIC_NAME' },
      { body: { sessionId: 's1', connectionKey: 'conn-off', publicName: 'mcp__off__run' }, code: 'CONNECTION_DISABLED' },
      { body: { sessionId: 's1', connectionKey: 'conn-always', publicName: 'mcp__always__ok' }, code: 'CONNECTION_NOT_SESSION_MODE' },
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__denied_admin' }, code: 'GOVERNANCE_DENIED' },
      { body: { sessionId: 's1', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__missing' }, code: 'TOOL_NOT_OBSERVED' },
      { body: { sessionId: 'missing_session', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' }, code: 'SESSION_UNAVAILABLE' },
    ];

    for (const { body, code } of badPayloads) {
      const res = mockRes();
      await grantRoute.handler(mockReq('POST', '/mcp-connector/session-tool-grant', body), res);
      assert.equal(JSON.parse(res.state.body).ok, false);
      assert.equal(JSON.parse(res.state.body).code, code, `expected ${code} for ${JSON.stringify(body)}`);
    }

    // GET /session-tool-grants fail-closed when sessionId missing or invalid
    const listRoute = h.route('/mcp-connector/session-tool-grants');
    const rMissing = mockRes();
    await listRoute.handler(mockReq('GET', '/mcp-connector/session-tool-grants'), rMissing);
    assert.equal(rMissing.state.status, 400);
    assert.equal(JSON.parse(rMissing.state.body).code, 'SESSION_UNAVAILABLE');

    const rUnknown = mockRes();
    await listRoute.handler(mockReq('GET', '/mcp-connector/session-tool-grants?sessionId=nope'), rUnknown);
    assert.equal(rUnknown.state.status, 404);
    assert.equal(JSON.parse(rUnknown.state.body).code, 'SESSION_UNAVAILABLE');

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic invalidation on scope narrowing, connection disable, tool disappearance, governance deny, and session deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-inv-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const toolNames = ['mcp__qcc__search', 'mcp__qcc__detail'];
    const bindings = new Map([['conn-qcc', new Set(['ws_dsh'])]]);
    const h = createHarness({ dataDir: dir, records, toolNames, bindings });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    // 1. Scope narrowed away from ws_dsh
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, true);
    bindings.set('conn-qcc', new Set(['ws_other']));
    h.sessionToolGrants.refresh({ notifyExternal: true });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    // Restore scope, grant again, then disable connection
    bindings.set('conn-qcc', new Set(['ws_dsh']));
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    records[0].enabled = false;
    h.sessionToolGrants.refresh({ notifyExternal: true });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    // Re-enable, grant again, then remove tool from Host
    records[0].enabled = true;
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    h.toolNames.splice(h.toolNames.indexOf('mcp__qcc__search'), 1);
    h.emit('tools/change', {});
    assert.equal(h.sessionToolGrants.isGranted(s1, 'mcp__qcc__search', { forProvision: true }), false);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    // Re-add tool, grant again, then deny via governance
    h.toolNames.push('mcp__qcc__search');
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    h.deniedTools.add('mcp__qcc__search');
    h.sessionToolGrants.refresh({ notifyExternal: true });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    // Re-allow governance, grant again, then delete session
    h.deniedTools.delete('mcp__qcc__search');
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, true);
    h.emit('session/deleted', { sessionId: 's1' });
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fork and subagent never inherit parent single-tool grants', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-fork-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const toolNames = ['mcp__qcc__search'];
    const h = createHarness({ dataDir: dir, records, toolNames });
    const parent = makeAgent('sess_parent', 'ws_dsh', { restrictions: h.restrictions });
    const fork = makeAgent('sess_fork', 'ws_dsh', {
      sessionId: 'sess_fork',
      header: { parentSession: 'sess_parent' },
      isFork: true,
      restrictions: h.restrictions,
    });
    const subagent = makeAgent('sub_1', 'ws_dsh', {
      sessionId: 'sess_parent',
      header: { origin: { kind: 'subagent' } },
      isSubagent: true,
      restrictions: h.restrictions,
    });
    h.addAgent(parent);
    h.addAgent(fork);
    h.addAgent(subagent);

    await h.sessionToolGrants.grant(parent, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    assert.equal(h.canCallTool(parent, 'mcp__qcc__search').allowed, true);

    // Fork and subagent must remain denied by BOTH restrict and guard
    assert.equal(h.canCallTool(fork, 'mcp__qcc__search').allowed, false);
    assert.equal(h.canCallTool(subagent, 'mcp__qcc__search').allowed, false);
    assert.ok((h.restrictions.get('sess_fork') ?? []).includes('mcp__qcc__search'));
    assert.ok((h.restrictions.get('sub_1') ?? []).includes('mcp__qcc__search'));

    // Subagent direct grant attempt is rejected
    await assert.rejects(
      () => h.sessionToolGrants.grant(subagent, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' }),
      (err) => err.code === 'SUBAGENT_FORBIDDEN',
    );

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restart recovery restores valid same-session+workspace grants and reports not_restored on mismatch/scope/tool/governance changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-restart-'));
  try {
    // Run 1: grant mcp__qcc__search for sess_1 in ws_dsh
    const records1 = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const h1 = createHarness({ dataDir: dir, records: records1, toolNames: ['mcp__qcc__search', 'mcp__qcc__risk'] });
    const s1Run1 = makeAgent('sess_1', 'ws_dsh', { restrictions: h1.restrictions });
    h1.addAgent(s1Run1);
    await h1.sessionToolGrants.grant(s1Run1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    await h1.sessionToolGrants.flush();
    h1.dispose();

    // Run 2 (valid restart): same sessionId + workspaceId + visible scope + observed tool + allowed governance
    const h2 = createHarness({
      dataDir: dir,
      records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
      toolNames: ['mcp__qcc__search', 'mcp__qcc__risk'],
      bindings: new Map([['conn-qcc', new Set(['ws_dsh'])]]),
    });
    const s1Run2 = makeAgent('sess_1', 'ws_dsh', { restrictions: h2.restrictions });
    h2.addAgent(s1Run2);
    const resRun2 = mockRes();
    await h2.route('/mcp-connector/session-tool-grants').handler(mockReq('GET', '/mcp-connector/session-tool-grants?sessionId=sess_1'), resRun2);
    assert.equal(resRun2.state.status, 200);
    const bodyRun2 = JSON.parse(resRun2.state.body);
    assert.equal(bodyRun2.restoreStatus, 'restored');
    assert.equal(bodyRun2.grants.length, 1);
    assert.equal(bodyRun2.grants[0].restoreStatus, 'restored');
    assert.equal(h2.canCallTool(s1Run2, 'mcp__qcc__search').allowed, true);
    assert.equal(h2.canCallTool(s1Run2, 'mcp__qcc__risk').allowed, false);
    h2.dispose();

    // Helper to assert failed restart scenarios from fresh copy of grant
    const cases = [
      {
        name: 'workspace mismatch',
        agentWs: 'ws_other',
        records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
        tools: ['mcp__qcc__search'],
        bindings: new Map([['conn-qcc', new Set(['ws_dsh', 'ws_other'])]]),
        denied: new Set(),
        expectedReason: 'WORKSPACE_MISMATCH',
      },
      {
        name: 'scope narrowed',
        agentWs: 'ws_dsh',
        records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
        tools: ['mcp__qcc__search'],
        bindings: new Map([['conn-qcc', new Set(['ws_other'])]]),
        denied: new Set(),
        expectedReason: 'SCOPE_DENIED',
      },
      {
        name: 'tool missing',
        agentWs: 'ws_dsh',
        records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
        tools: ['mcp__qcc__risk'],
        bindings: new Map([['conn-qcc', new Set(['ws_dsh'])]]),
        denied: new Set(),
        expectedReason: 'TOOL_NOT_OBSERVED',
      },
      {
        name: 'governance denied',
        agentWs: 'ws_dsh',
        records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
        tools: ['mcp__qcc__search'],
        bindings: new Map([['conn-qcc', new Set(['ws_dsh'])]]),
        denied: new Set(['mcp__qcc__search']),
        expectedReason: 'GOVERNANCE_DENIED',
      },
      {
        name: 'connection disabled',
        agentWs: 'ws_dsh',
        records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: false }],
        tools: ['mcp__qcc__search'],
        bindings: new Map([['conn-qcc', new Set(['ws_dsh'])]]),
        denied: new Set(),
        expectedReason: 'CONNECTION_DISABLED',
      },
    ];

    for (const c of cases) {
      const caseDir = mkdtempSync(join(tmpdir(), 'mcp-grants-case-'));
      try {
        // Seed valid grant
        const seed = createHarness({
          dataDir: caseDir,
          records: [{ key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true }],
          toolNames: ['mcp__qcc__search'],
        });
        const seedAgent = makeAgent('sess_1', 'ws_dsh', { restrictions: seed.restrictions });
        seed.addAgent(seedAgent);
        await seed.sessionToolGrants.grant(seedAgent, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
        await seed.sessionToolGrants.flush();
        seed.dispose();

        // Restart under failure condition
        const restarted = createHarness({
          dataDir: caseDir,
          records: c.records,
          toolNames: c.tools,
          bindings: c.bindings,
          deniedTools: c.denied,
        });
        const agent = makeAgent('sess_1', c.agentWs, { restrictions: restarted.restrictions });
        restarted.addAgent(agent);

        const res = mockRes();
        await restarted.route('/mcp-connector/session-tool-grants').handler(
          mockReq('GET', '/mcp-connector/session-tool-grants?sessionId=sess_1'),
          res,
        );
        assert.equal(res.state.status, 200, c.name);
        const body = JSON.parse(res.state.body);
        assert.equal(body.restoreStatus, 'not_restored', c.name);
        assert.equal(body.grants.length, 0, c.name);
        assert.equal(body.notRestored[0].restoreStatus, 'not_restored', c.name);
        assert.equal(body.notRestored[0].reason, c.expectedReason, c.name);
        assert.equal(restarted.canCallTool(agent, 'mcp__qcc__search').allowed, false, c.name);
        restarted.dispose();
      } finally {
        rmSync(caseDir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/mcp <server> stays active past 24h without expiring, revokes via /mcp drop, and explicit ttlMinutes: 30 still expires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-ttl-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const toolNames = ['mcp__qcc__search', 'mcp__qcc__risk'];
    const h = createHarness({ dataDir: dir, records, toolNames });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    // 1. /mcp qcc activates both tools persistently (expiresAt === null)
    const cmdRes = await h.command().handler({ rawInput: 'qcc', agent: s1 });
    assert.equal(cmdRes.kind, 'success');
    assert.match(cmdRes.text, /已为当前会话激活（本会话有效，重启后重置；单工具授权另有持久存储，\/mcp drop 可撤销）：qcc\(2工具\)/);
    const initialStatus = h.sessionInjection.status(s1);
    assert.equal(initialStatus.activeCount, 2);
    assert.deepEqual(initialStatus.active.map((item) => item.expiresAt), [null, null]);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, true);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, true);

    // 2. Persistent grant store MUST NOT report /mcp activations as persistent grants
    const grantStatus = await h.sessionToolGrants.getSessionGrants(s1);
    assert.equal(grantStatus.activeCount, 0);
    assert.deepEqual(grantStatus.grants, []);

    // slash-catalog reports status: 'session_active' for /mcp persistent activations
    const catRes = mockRes();
    await h.route('/mcp-connector/slash-catalog').handler(mockReq('GET', '/mcp-connector/slash-catalog?sessionId=s1'), catRes);
    const catBody = JSON.parse(catRes.state.body);
    assert.deepEqual(catBody.servers[0].tools, [
      { publicName: 'mcp__qcc__risk', toolName: 'risk', status: 'session_active' },
      { publicName: 'mcp__qcc__search', toolName: 'search', status: 'session_active' },
    ]);

    // 3. Advance clock past 31 minutes and 24 hours -> /mcp activation stays active without expiring
    h.advanceTime(31 * 60 * 1000);
    h.sessionInjection.refresh();
    assert.equal(h.sessionInjection.status(s1).activeCount, 2);
    h.advanceTime(24 * 60 * 60 * 1000);
    h.sessionInjection.refresh();
    assert.equal(h.sessionInjection.status(s1).activeCount, 2);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, true);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, true);

    // 4. /mcp drop revokes persistent /mcp activation cleanly
    const dropRes = await h.command().handler({ rawInput: 'drop qcc', agent: s1 });
    assert.equal(dropRes.kind, 'success');
    assert.equal(h.sessionInjection.status(s1).activeCount, 0);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, false);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, false);

    // 5. Explicit ttlMinutes: 30 still expires on schedule and leaves single-tool persistent grants intact
    const rev = h.sessionInjection.status(s1).revision;
    const timed = h.sessionInjection.activate(s1, {
      connectionKey: 'conn-qcc',
      publicNames: ['mcp__qcc__search', 'mcp__qcc__risk'],
      ttlMinutes: 30,
      expectedRevision: rev,
      confirmed: true,
    });
    assert.equal(timed.active.every((item) => typeof item.expiresAt === 'number'), true);
    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    h.advanceTime(31 * 60 * 1000);
    h.sessionInjection.refresh();
    assert.equal(h.sessionInjection.status(s1).activeCount, 0);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__search').allowed, true);
    assert.equal(h.canCallTool(s1, 'mcp__qcc__risk').allowed, false);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dormant session connection exposes cached enableable tools in slash-catalog, provisions on single-tool grant, and releases on revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-dormant-'));
  try {
    const records = [
      { key: 'json-gitnexus', serverName: 'gitnexus', name: 'GitNexus', injectionMode: 'session', enabled: true },
    ];
    const observedNames = [];
    const restrictions = new Map();
    const guards = [];
    const routes = [];
    const agents = [];
    let provisionedCount = 0;
    let releasedKeys = [];

    const ctx = {
      tools: {
        definitions: () => observedNames.map((name) => ({ name })),
        guard: (fn) => { guards.push(fn); return () => {}; },
        restrict: () => () => {},
      },
      inject(services, callback) {
        const scope = {
          effect: (fn) => fn(),
          agents: {
            list: () => agents,
            get: (id) => agents.find((a) => a.id === id),
            on: () => () => {},
          },
          commands: { register: () => () => {} },
          webServer: { register: (route) => { routes.push(route); return () => {}; } },
          connection: { admit: () => ({ peer: { id: 'owner', principal: { kind: 'owner' } } }) },
        };
        callback(scope);
        return () => {};
      },
      on: () => () => {},
    };

    const s1 = makeAgent('sess_dormant', 'ws_dsh', { restrictions });
    agents.push(s1);

    let sessionInjection;
    const grants = createSessionToolGrantsController(ctx, {
      getRecords: () => records,
      workspaceIdForAgent: (a) => a.workspaceId,
      isRecordVisible: (r, a) => a.workspaceId === 'ws_dsh',
      isToolAllowed: (name) => name !== 'mcp__gitnexus__denied_tool',
      isExternallyActive: (agent, name) => sessionInjection?.inspect(name, agent)?.active === true,
      onChange: () => sessionInjection?.refresh(),
      ensureProvisioned: async (record) => {
        provisionedCount += 1;
        if (record.key === 'json-gitnexus' && observedNames.length === 0) {
          observedNames.push('mcp__gitnexus__list_repos', 'mcp__gitnexus__query', 'mcp__gitnexus__denied_tool');
        }
      },
      releaseIfIdle: async (record) => {
        releasedKeys.push(record.key);
      },
      manageRestriction: false,
      dataDir: dir,
    });
    sessionInjection = createSessionToolInjectionController(ctx, {
      getRecords: () => records,
      workspaceIdForAgent: (a) => a.workspaceId,
      isRecordVisible: (r, a) => a.workspaceId === 'ws_dsh',
      isToolAllowed: (name) => name !== 'mcp__gitnexus__denied_tool',
      isExternallyActive: (agent, name) => grants.isGranted(agent, name),
    });
    grants.mountAgents({
      agents: { list: () => agents, get: (id) => agents.find((a) => a.id === id), on: () => () => {} },
      on: () => () => {},
    });
    sessionInjection.mountAgents({
      agents: { list: () => agents, get: (id) => agents.find((a) => a.id === id), on: () => () => {} },
      on: () => () => {},
    });
    registerSlashMcp(ctx, {
      getRecords: () => records,
      sessionInjection,
      sessionToolGrants: grants,
      isRecordVisible: (r, a) => a.workspaceId === 'ws_dsh',
      isToolAllowed: (name) => name !== 'mcp__gitnexus__denied_tool',
      getCachedTools: () => [
        { publicName: 'mcp__gitnexus__list_repos', toolName: 'list_repos' },
        { publicName: 'mcp__gitnexus__query', toolName: 'query' },
        { publicName: 'mcp__gitnexus__denied_tool', toolName: 'denied_tool' },
      ],
      isDormant: () => observedNames.length === 0,
    });

    const catalogRoute = routes.find((r) => r.path === '/mcp-connector/slash-catalog');
    // 1. Before spawn, slash-catalog exposes cached allowed tools as enableable (denied tool excluded)
    const rBefore = mockRes();
    await catalogRoute.handler(mockReq('GET', '/mcp-connector/slash-catalog?sessionId=sess_dormant'), rBefore);
    assert.equal(rBefore.state.status, 200);
    const beforeBody = JSON.parse(rBefore.state.body);
    assert.equal(beforeBody.servers[0].dormant, true);
    assert.equal(beforeBody.servers[0].activeToolCount, 0);
    assert.equal(beforeBody.servers[0].totalToolCount, 2);
    assert.deepEqual(beforeBody.servers[0].tools, [
      { publicName: 'mcp__gitnexus__list_repos', toolName: 'list_repos', status: 'enableable' },
      { publicName: 'mcp__gitnexus__query', toolName: 'query', status: 'enableable' },
    ]);

    // 2. Granting a denied tool fails BEFORE provisioning (no needless spawn)
    await assert.rejects(
      () => grants.grant(s1, { connectionKey: 'json-gitnexus', publicName: 'mcp__gitnexus__denied_tool' }),
      (err) => err.code === 'GOVERNANCE_DENIED',
    );
    assert.equal(provisionedCount, 0);

    // 3. Granting one allowed tool provisions on demand and opens ONLY that 1 tool
    const granted = await grants.grant(s1, { connectionKey: 'json-gitnexus', publicName: 'mcp__gitnexus__list_repos' });
    assert.equal(granted.ok, true);
    assert.equal(provisionedCount, 1);
    assert.equal(grants.isGranted(s1, 'mcp__gitnexus__list_repos'), true);
    assert.equal(grants.isGranted(s1, 'mcp__gitnexus__query'), false);
    assert.equal(restrictions.get('sess_dormant')?.includes('mcp__gitnexus__list_repos') ?? false, false);
    assert.equal(restrictions.get('sess_dormant')?.includes('mcp__gitnexus__query') ?? false, true);

    // 4. Revoking that single tool triggers releaseIfIdle
    const revoked = await grants.revoke(s1, { connectionKey: 'json-gitnexus', publicName: 'mcp__gitnexus__list_repos' });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.revoked, true);
    assert.deepEqual(releasedKeys, ['json-gitnexus']);

    grants.dispose();
    sessionInjection.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('P0-1: idle release and reconcile keep persisted grants while the session connection is dormant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p01-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const toolNames = ['mcp__qcc__search'];
    let dormant = false;
    const h = createHarness({ dataDir: dir, records, toolNames, isDormant: () => dormant });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    assert.equal(h.sessionToolGrants.hasPersistedGrantsForConnection('conn-qcc'), true);

    // Host no longer observes the tool and the connection is dormant: keep as pending, never delete.
    toolNames.length = 0;
    dormant = true;
    h.sessionToolGrants.refresh({ notifyExternal: true });
    const pending = await h.sessionToolGrants.getSessionGrants(s1);
    assert.equal(pending.activeCount, 1);
    assert.equal(pending.grants[0].restoreStatus, 'pending');
    assert.equal(pending.grants[0].pendingReason, 'CONNECTION_DORMANT');
    assert.equal(h.sessionToolGrants.isGranted(s1, 'mcp__qcc__search', { forProvision: true }), true);
    assert.equal(h.sessionToolGrants.isGranted(s1, 'mcp__qcc__search'), false);
    assert.equal(pending.restoreStatus, 'pending');
    assert.equal(h.sessionToolGrants.hasPersistedGrantsForConnection('conn-qcc'), true);
    const onDisk = JSON.parse(readFileSync(join(dir, 'session-tool-grants.json'), 'utf8'));
    assert.equal(onDisk.grants.length, 1);

    // Once the connection is live again and the tool is still absent, the grant is finally invalidated.
    dormant = false;
    h.sessionToolGrants.refresh({ notifyExternal: true });
    const gone = await h.sessionToolGrants.getSessionGrants(s1);
    assert.equal(gone.activeCount, 0);
    assert.equal(gone.notRestored[0].reason, 'TOOL_NOT_OBSERVED');
    assert.equal(h.sessionToolGrants.hasPersistedGrantsForConnection('conn-qcc'), false);
    const afterDisk = JSON.parse(readFileSync(join(dir, 'session-tool-grants.json'), 'utf8'));
    assert.equal(afterDisk.grants.length, 0);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3: corrupt grant file is quarantined, never treated as empty, and writes fail closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p03-'));
  try {
    const file = join(dir, 'session-tool-grants.json');
    writeFileSync(file, '{ this is not json', 'utf8');
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const h = createHarness({ dataDir: dir, records, toolNames: ['mcp__qcc__search'] });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    const caps = h.sessionToolGrants.capabilities();
    assert.equal(caps.persistentStorage, false);
    assert.match(caps.storageBlockedReason, /JSON 损坏/);
    const backup = readdirSync(dir).find((name) => name.startsWith('session-tool-grants.json.corrupt-'));
    assert.ok(backup, 'corrupt file must be backed up');
    assert.equal(readFileSync(join(dir, backup), 'utf8'), '{ this is not json');
    assert.equal(existsSync(file), false);

    await assert.rejects(
      () => h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' }),
      (err) => err.code === 'SESSION_GRANTS_STORAGE_BLOCKED' && err.statusCode === 503,
    );
    assert.equal(existsSync(file), false, 'blocked storage must never be overwritten with empty state');
    const status = await h.sessionToolGrants.getSessionGrants(s1);
    assert.equal(status.activeCount, 0);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-5: grant and revoke routes reject cross-site and non-JSON POSTs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p05-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const h = createHarness({ dataDir: dir, records, toolNames: ['mcp__qcc__search'] });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);
    const grantPath = '/mcp-connector/session-tool-grant';
    const revokePath = '/mcp-connector/session-tool-revoke';
    const body = { sessionId: 's1', connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' };
    const post = async (routePath, payload, headers) => {
      const res = mockRes();
      await h.route(routePath).handler(mockReq('POST', routePath, payload, headers), res);
      return res.state;
    };

    // No Sec-Fetch-Site / Origin / marker header -> CSRF rejection.
    let state = await post(grantPath, body, { 'sec-fetch-site': undefined, origin: undefined });
    assert.equal(state.status, 403);
    assert.equal(JSON.parse(state.body).code, 'CSRF_FORBIDDEN');

    // Explicit cross-site fetch metadata.
    state = await post(grantPath, body, { 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' });
    assert.equal(state.status, 403);
    assert.equal(JSON.parse(state.body).code, 'CSRF_FORBIDDEN');

    // Same-origin fallback via Origin must still match Host.
    state = await post(grantPath, body, { 'sec-fetch-site': undefined, origin: 'http://evil.example' });
    assert.equal(state.status, 403);
    assert.equal(JSON.parse(state.body).code, 'CSRF_FORBIDDEN');

    // DNS-rebinding shape: Origin matches Host, but Host is not loopback/trusted.
    state = await post(grantPath, body, { host: 'evil.example:51213', origin: 'http://evil.example:51213', 'sec-fetch-site': 'same-origin' });
    assert.equal(state.status, 403);
    assert.equal(JSON.parse(state.body).code, 'CSRF_FORBIDDEN');

    // Simple form/text submissions are rejected even when same-origin.
    state = await post(grantPath, body, { 'content-type': 'text/plain' });
    assert.equal(state.status, 415);
    assert.equal(JSON.parse(state.body).code, 'INVALID_CONTENT_TYPE');

    // Non-browser clients must prove intent with the exact marker header.
    state = await post(grantPath, body, { 'sec-fetch-site': undefined, origin: undefined, 'x-mcp-connector-request': 'session-tool-grant' });
    assert.equal(state.status, 200);
    assert.equal(JSON.parse(state.body).ok, true);

    // Same protections on revoke.
    state = await post(revokePath, body, { 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' });
    assert.equal(state.status, 403);
    state = await post(revokePath, body, { 'content-type': 'text/plain' });
    assert.equal(state.status, 415);
    state = await post(revokePath, body, { 'sec-fetch-site': undefined, origin: undefined, 'x-mcp-connector-request': 'session-tool-revoke' });
    assert.equal(state.status, 200);
    assert.equal(JSON.parse(state.body).revoked, true);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-11: /mcp drop revokes session injection AND single-tool grants, and states what remains active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p111-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
      { key: 'conn-always', serverName: 'always-srv', name: 'Always', injectionMode: 'always', enabled: true },
    ];
    const toolNames = ['mcp__qcc__search', 'mcp__qcc__risk', 'mcp__always-srv__pinned'];
    const h = createHarness({
      dataDir: dir,
      records,
      toolNames,
      isToolAlwaysOn: (name) => name === 'mcp__always-srv__pinned',
    });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);

    await h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' });
    h.sessionInjection.activate(s1, {
      connectionKey: 'conn-qcc',
      publicNames: ['mcp__qcc__search', 'mcp__qcc__risk'],
      expectedRevision: h.sessionInjection.status(s1).revision,
      confirmed: true,
    });
    assert.equal(h.sessionInjection.status(s1).activeCount, 2);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 1);

    const dropAll = await h.command().handler({ rawInput: 'drop', agent: s1 });
    assert.equal(dropAll.kind, 'success');
    assert.match(dropAll.text, /单工具授权 1 个/);
    assert.match(dropAll.text, /未受影响：1 个自动注入（always）连接、1 个常驻覆写工具/);
    assert.equal(h.sessionInjection.status(s1).activeCount, 0);
    assert.equal((await h.sessionToolGrants.getSessionGrants(s1)).activeCount, 0);

    // Dropping an always-mode server must say it is not affected instead of claiming success.
    const dropAlways = await h.command().handler({ rawInput: 'drop always-srv', agent: s1 });
    assert.match(dropAlways.text, /自动注入（always）不受 \/mcp drop 影响：always-srv/);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-14: tools/change bursts coalesce into a single refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p114-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    let refreshes = 0;
    let h;
    const onChangeImpl = () => {
      refreshes += 1;
      h?.sessionInjection?.refresh();
    };
    h = createHarness({ dataDir: dir, records, toolNames: ['mcp__qcc__search'], onChangeImpl });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);
    const baseline = refreshes;

    for (let i = 0; i < 8; i += 1) h.emit('tools/change', { tools: [] });
    await sleep(90);
    assert.equal(refreshes - baseline, 1, 'a tools/change burst must produce exactly one onChange refresh');

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-9: failed persist rolls back the in-memory grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-grants-p29-'));
  try {
    const records = [
      { key: 'conn-qcc', serverName: 'qcc', name: 'QCC', injectionMode: 'session', enabled: true },
    ];
    const storageFile = join(dir, 'blocked-grants.json');
    const h = createHarness({ dataDir: dir, records, toolNames: ['mcp__qcc__search'], storageFile });
    const s1 = makeAgent('s1', 'ws_dsh', { restrictions: h.restrictions });
    h.addAgent(s1);
    // Make the atomic rename fail: target path now exists as a directory.
    mkdirSync(storageFile);

    await assert.rejects(() => h.sessionToolGrants.grant(s1, { connectionKey: 'conn-qcc', publicName: 'mcp__qcc__search' }));
    const status = await h.sessionToolGrants.getSessionGrants(s1);
    assert.equal(status.activeCount, 0);
    assert.deepEqual(status.grants, []);
    assert.equal(h.sessionToolGrants.isGranted(s1, 'mcp__qcc__search'), false);
    assert.equal(h.sessionToolGrants.hasPersistedGrantsForConnection('conn-qcc'), false);

    h.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
