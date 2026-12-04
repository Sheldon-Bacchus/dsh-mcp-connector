/**
 * P1 回归：工作区判定必须跟随实时 cwd（working-directory/change），
 * 不能被创建期 workspace.sessionIds 死锁在旧项目。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WORKING_DIRECTORY_EVENT, WORKSPACE_ROOT_CHANGE_EVENT, createLiveWorkspaceTracker } from '../lib/live-workspace.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';
import { createSessionToolGrantsController } from '../lib/session-tool-grants.js';
import { connectionVisibleInWorkspace } from '../lib/connection-scopes.js';

const PATH_A = resolve('fixtures', 'ws-a');
const PATH_B = resolve('fixtures', 'ws-b');
const PATH_C = resolve('fixtures', 'ws-c');
const PATH_B_SUB = join(PATH_B, 'packages', 'demo');

const WS_A = { id: 'ws_a', title: '项目A', path: PATH_A, sessionIds: ['sess-1'] };
const WS_B = { id: 'ws_b', title: '项目B', path: PATH_B, sessionIds: [] };

const RECORDS = [
  { key: 'conn-a', serverName: 'alpha', name: 'Alpha', injectionMode: 'session', enabled: true },
  { key: 'conn-b', serverName: 'beta', name: 'Beta', injectionMode: 'session', enabled: true },
];
const TOOL_NAMES = ['mcp__alpha__ping', 'mcp__beta__ping'];
const BINDINGS = [
  { connectionKey: 'conn-a', global: false, projects: ['ws_a'] },
  { connectionKey: 'conn-b', global: false, projects: ['ws_b'] },
];

function createHarness({ storageFile, workspaces = [WS_A, WS_B], headerCwd = PATH_A, sessionId = 'sess-1', env = {} } = {}) {
  const listeners = new Map();
  const guards = [];
  const restrictions = new Map();
  const agents = [];
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  };

  const toolsSvc = {
    definitions: () => TOOL_NAMES.map((name) => ({ name })),
    guard: (fn) => {
      guards.push(fn);
      return () => {
        const index = guards.indexOf(fn);
        if (index >= 0) guards.splice(index, 1);
      };
    },
    restrict: ({ deny }) => {
      const layer = [...deny];
      restrictions.set('host', layer);
      // 宿主 tools.restrict 是分层叠加：dispose 只撤销自己这一层。
      return () => {
        if (restrictions.get('host') === layer) restrictions.delete('host');
      };
    },
  };
  const agentCtx = {
    agents: { list: () => [...agents], get: (id) => agents.find((candidate) => candidate.id === id) },
    on,
  };
  const ctx = {
    tools: toolsSvc,
    on,
    workspaceRegistry: {
      list: () => workspaces,
      get: (id) => workspaces.find((workspace) => workspace.id === id),
    },
  };

  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { cwd: headerCwd } },
    ctx: {
      tools: {
        restrict({ deny }) {
          const layer = [...deny];
          restrictions.set(sessionId, layer);
          return () => {
            if (restrictions.get(sessionId) === layer) restrictions.delete(sessionId);
          };
        },
      },
    },
  };
  agents.push(agent);

  let tracker;
  let injection;
  let grants;
  const workspaceIdForAgent = (target) => tracker.resolveWorkspaceId(target, { workspaces, ...env });
  const isRecordVisible = (record, target) => connectionVisibleInWorkspace(
    BINDINGS.find((binding) => binding.connectionKey === record.key) ?? { global: true, projects: [] },
    workspaceIdForAgent(target),
  );

  tracker = createLiveWorkspaceTracker(ctx, {
    // 与 index.js 的 onDirectoryChange 胶水一致：目录变了就立刻重算授权与守卫。
    onDirectoryChange: () => {
      grants.refresh({ notifyExternal: true });
      injection.refresh();
    },
  });
  grants = createSessionToolGrantsController(ctx, {
    getRecords: () => RECORDS,
    workspaceIdForAgent,
    isRecordVisible,
    isToolAllowed: () => true,
    isToolAlwaysOn: () => false,
    isExternallyActive: (target, publicName) => injection.inspect(publicName, target)?.active === true,
    onChange: () => injection.refresh(),
    manageRestriction: false,
    storageFile,
  });
  injection = createSessionToolInjectionController(ctx, {
    getRecords: () => RECORDS,
    workspaceIdForAgent,
    isRecordVisible,
    isToolAllowed: () => true,
    isToolAlwaysOn: () => false,
    isExternallyActive: (target, publicName) => grants.isGranted(target, publicName),
  });
  grants.mountAgents(agentCtx);
  injection.mountAgents(agentCtx);

  function canCallTool(target, name) {
    if ((restrictions.get(target.id) ?? []).includes(name)) return { allowed: false, by: 'restrict' };
    for (const guard of guards) {
      const verdict = guard({ name, agent: target });
      if (verdict) return { allowed: false, by: 'guard', reason: verdict };
    }
    return { allowed: true };
  }

  return {
    agent,
    tracker,
    injection,
    grants,
    restrictions,
    guards,
    canCallTool,
    workspaceIdForAgent,
    isRecordVisible,
    changeDirectory(cwd) {
      emit('session/event', { id: sessionId }, { type: WORKING_DIRECTORY_EVENT, data: { cwd } });
    },
    dispose() {
      grants.dispose();
      injection.dispose();
      tracker.dispose();
    },
  };
}

test('P1: working-directory/change 后工作区判定、可见性、守卫与单工具授权立即切到新工作区', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-live-ws-'));
  const h = createHarness({ storageFile: join(dir, 'session-tool-grants.json') });
  try {
    const { agent } = h;
    // 1. 创建期事实：sessionIds 绑定 ws_a，header.cwd 也在 A。
    assert.equal(h.workspaceIdForAgent(agent), 'ws_a');
    assert.equal(h.isRecordVisible(RECORDS[0], agent), true);
    assert.equal(h.isRecordVisible(RECORDS[1], agent), false);

    // 2. 在 A 里授权 A 专属连接的工具 → 放行。
    await h.grants.grant(agent, { connectionKey: 'conn-a', publicName: 'mcp__alpha__ping' });
    assert.deepEqual(h.canCallTool(agent, 'mcp__alpha__ping'), { allowed: true });

    // 3. cd 到 B：实时 cwd 事件广播。
    h.changeDirectory(PATH_B);

    assert.equal(h.tracker.liveCwdForAgent(agent), PATH_B);
    assert.equal(h.workspaceIdForAgent(agent), 'ws_b', '实时 cwd 必须压过创建期 sessionIds');
    assert.equal(h.isRecordVisible(RECORDS[0], agent), false, 'A 专属连接在新工作区不可见');
    assert.equal(h.isRecordVisible(RECORDS[1], agent), true, 'B 专属连接在新工作区可见');

    // 4. 旧授权不再放行：grant 记录的工作区是 A，cd 后核验失败。
    assert.equal(h.grants.isGranted(agent, 'mcp__alpha__ping'), false);
    const deniedA = h.canCallTool(agent, 'mcp__alpha__ping');
    assert.equal(deniedA.allowed, false);
    // tools.guard 自身也必须按新工作区拒绝（不只是 restriction 列表）。
    const guardVerdict = h.guards.map((guard) => guard({ name: 'mcp__alpha__ping', agent })).find(Boolean);
    assert.match(String(guardVerdict ?? ''), /不属于当前工作区/);
    // 守卫/限制列表必须立刻按 B 的事实重装：A 的会话工具被写进拒绝列表。
    assert.ok((h.restrictions.get('sess-1') ?? []).includes('mcp__alpha__ping'));

    // 5. B 里授权 B 的工具 → 放行（拒绝列表随之移除），此时再授权 A 的工具被作用域拒绝。
    await h.grants.grant(agent, { connectionKey: 'conn-b', publicName: 'mcp__beta__ping' });
    assert.deepEqual(h.canCallTool(agent, 'mcp__beta__ping'), { allowed: true });
    assert.equal(h.guards.map((guard) => guard({ name: 'mcp__beta__ping', agent })).find(Boolean), undefined);
    assert.ok(!(h.restrictions.get('sess-1') ?? []).includes('mcp__beta__ping'));
    assert.ok((h.restrictions.get('sess-1') ?? []).includes('mcp__alpha__ping'));
    await assert.rejects(
      () => h.grants.grant(agent, { connectionKey: 'conn-a', publicName: 'mcp__alpha__ping' }),
      (error) => error?.code === 'SCOPE_DENIED',
    );

    // 6. 回到 A：判定与可见性跟着回滚。
    h.changeDirectory(PATH_A);
    assert.equal(h.workspaceIdForAgent(agent), 'ws_a');
    assert.equal(h.isRecordVisible(RECORDS[0], agent), true);
    assert.equal(h.isRecordVisible(RECORDS[1], agent), false);
    assert.equal(h.grants.isGranted(agent, 'mcp__beta__ping'), false);
  } finally {
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1: 实时事实的其它来源（事件日志 / projection / workingDirectory 服务）同样压过创建期 header.cwd', () => {
  const workspaces = [WS_A, WS_B];
  const tracker = createLiveWorkspaceTracker({
    on: () => () => {},
    workingDirectory: {
      get: () => PATH_B,
    },
  });
  try {
    // a) session 事件日志里的最新 working-directory/change（宿主重启后内存映射为空时仍可用）。
    const byEventLog = {
      id: 'sess-1',
      session: {
        id: 'sess-1',
        header: { cwd: PATH_A },
        events: [
          { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_A } },
          { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_B } },
          { type: 'turn/end', data: {} },
        ],
      },
    };
    assert.equal(tracker.liveCwdForAgent(byEventLog), PATH_B);
    assert.equal(tracker.resolveWorkspaceId(byEventLog, { workspaces }), 'ws_b');

    // b) runtime projection。
    const byProjection = {
      id: 'sess-5',
      session: { id: 'sess-5', header: { cwd: PATH_A }, projections: { values: { workingDirectory: PATH_B } } },
    };
    assert.equal(tracker.resolveWorkspaceId(byProjection, { workspaces }), 'ws_b');

    // c) workingDirectory 服务（按 stateOf(session) 取实时目录）。
    const byService = { id: 'sess-6', session: { id: 'sess-6', header: { cwd: PATH_A } } };
    assert.equal(tracker.resolveWorkspaceId(byService, { workspaces }), 'ws_b');
  } finally {
    tracker.dispose();
  }
});

test('P1: 无实时目录变更时保留 workspace.sessionIds → header.cwd → 父链回退，且未注册目录 fail closed', () => {
  const events = [];
  const ctx = {
    tools: { definitions: () => TOOL_NAMES.map((name) => ({ name })) },
    on: (event, fn) => {
      events.push([event, fn]);
      return () => {};
    },
    workspaceRegistry: { list: () => [WS_A, WS_B], get: (id) => [WS_A, WS_B].find((workspace) => workspace.id === id) },
  };
  const tracker = createLiveWorkspaceTracker(ctx);
  const workspaces = [WS_A, WS_B];
  try {
    // a) 无实时事件：sessionIds 优先（即使 header.cwd 在别的目录）。
    const bound = { id: 'sess-1', session: { id: 'sess-1', header: { cwd: PATH_A } } };
    assert.equal(tracker.liveCwdForAgent(bound), '');
    assert.equal(tracker.resolveWorkspaceId(bound, { workspaces }), 'ws_a');

    // b) 没有 sessionIds 绑定：回退 header.cwd（含子目录前缀匹配）。
    const byHeader = { id: 'sess-2', session: { id: 'sess-2', header: { cwd: PATH_B_SUB } } };
    assert.equal(tracker.resolveWorkspaceId(byHeader, { workspaces }), 'ws_b');

    // c) 完全没有 cwd：沿父链（父会话 sessionIds）继承。
    const child = { id: 'sess-3', session: { id: 'sess-3', header: {} }, isSubagent: true };
    const parent = { id: 'sess-4', session: { id: 'sess-4', header: { cwd: PATH_B } } };
    assert.equal(
      tracker.resolveWorkspaceId(child, {
        workspaces,
        isSubagent: () => true,
        parentSessionIdFor: () => 'sess-1',
      }),
      'ws_a',
    );
    assert.equal(
      tracker.resolveWorkspaceId(child, {
        workspaces,
        isSubagent: () => true,
        parentSessionIdFor: () => null,
        parentAgentFor: () => parent,
      }),
      'ws_b',
    );

    // d) cd 到未注册目录：绑定未知，绝不回退创建期 sessionIds。
    tracker.note('sess-1', PATH_C);
    assert.equal(tracker.movedFromCreation(bound), true);
    assert.equal(tracker.resolveWorkspaceId(bound, { workspaces }), undefined);

    // e) 非目录事件不改变实时 cwd。
    tracker.note('sess-1', '');
    assert.equal(tracker.liveCwdForSession('sess-1'), PATH_C);
    // 监听种类增加后注册计数不再固定，只断言两类监听都挂上了。
    assert.ok(events.some(([name]) => name === 'session/event'), 'tracker 必须挂到 session/event 上');
    assert.ok(events.some(([name]) => name === 'session/disposed'), 'tracker 必须挂到 session/disposed 上');
  } finally {
    tracker.dispose();
  }
});
function createCtx() {
  const listeners = new Map();
  const registered = [];
  const on = (event, fn) => {
    registered.push([event, fn]);
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  };
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  return { ctx: { on }, emit, registered };
}

test('P1-2: workspace-root/change 同样切换工作区；不带 cwd 时 fail closed；session/disposed 清理状态', () => {
  const workspaces = [{ ...WS_A, sessionIds: ['sess-9'] }, { ...WS_B, sessionIds: [] }];
  const { ctx, emit } = createCtx();
  const changes = [];
  const tracker = createLiveWorkspaceTracker(ctx, { onDirectoryChange: (event) => changes.push(event) });
  const agent = { id: 'sess-9', session: { id: 'sess-9', header: { cwd: PATH_A } } };
  const other = { id: 'sess-10', session: { id: 'sess-10', header: { cwd: PATH_A } } };
  const otherWorkspaces = [{ ...WS_A, sessionIds: ['sess-10'] }, WS_B];
  try {
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces }), 'ws_a');
    assert.equal(tracker.resolveWorkspaceId(other, { workspaces: otherWorkspaces }), 'ws_a');

    // a) 新版事件带 cwd：与 working-directory/change 等价。
    emit('session/event', agent.session, { type: WORKSPACE_ROOT_CHANGE_EVENT, data: { cwd: PATH_B } });
    assert.deepEqual(changes, [{ sessionId: 'sess-9', cwd: PATH_B }]);
    assert.equal(tracker.resolveWorkspaceId(agent, { workspaces }), 'ws_b');

    // b) 新版事件不带 cwd：变更已发生但实时路径不可读 → fail closed，绝不回退 sessionIds。
    emit('session/event', other.session, { type: WORKSPACE_ROOT_CHANGE_EVENT });
    assert.equal(tracker.liveCwdForAgent(other), '');
    assert.equal(tracker.hasChanged('sess-10'), true);
    assert.equal(tracker.resolveWorkspaceId(other, { workspaces: otherWorkspaces }), undefined);
    assert.equal(changes.length, 1, '不带 cwd 的事件不触发刷新回调');

    // c) 旧事件类型仍然可用。
    emit('session/event', other.session, { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_B } });
    assert.equal(tracker.resolveWorkspaceId(other, { workspaces: otherWorkspaces }), 'ws_b');
    assert.equal(changes.length, 2);

    // d) session/disposed：实时路径与变更标记一并清理，不把旧事实留给复用 id。
    emit('session/disposed', other.session);
    assert.equal(tracker.liveCwdForSession('sess-10'), '');
    assert.equal(tracker.hasChanged('sess-10'), false);
    assert.equal(tracker.resolveWorkspaceId(other, { workspaces: otherWorkspaces }), 'ws_a');

    // e) dispose 解绑全部监听并清空状态。
    tracker.dispose();
    const before = changes.length;
    emit('session/event', agent.session, { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_A } });
    assert.equal(changes.length, before);
    assert.equal(tracker.snapshot().size, 0);
    assert.equal(tracker.changedSessionKeys().size, 0);
  } finally {
    tracker.dispose();
  }
});

test('P1-2: 事件日志里的 workspace-root/change 同样压过创建期 header.cwd，缺 cwd 时 fail closed', () => {
  const workspaces = [WS_A, WS_B];
  const tracker = createLiveWorkspaceTracker({ on: () => () => {} });
  try {
    const byNewEvent = {
      id: 'sess-11',
      session: {
        id: 'sess-11',
        header: { cwd: PATH_A },
        events: [
          { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_A } },
          { type: WORKSPACE_ROOT_CHANGE_EVENT, data: { cwd: PATH_B } },
        ],
      },
    };
    assert.equal(tracker.liveCwdForAgent(byNewEvent), PATH_B);
    assert.equal(tracker.resolveWorkspaceId(byNewEvent, { workspaces }), 'ws_b');

    // 最新根目录变更事件不带 cwd：不得回退到更早的 cwd。
    const unknown = {
      id: 'sess-12',
      session: {
        id: 'sess-12',
        header: { cwd: PATH_A },
        events: [
          { type: WORKING_DIRECTORY_EVENT, data: { cwd: PATH_B } },
          { type: WORKSPACE_ROOT_CHANGE_EVENT, data: {} },
        ],
      },
    };
    assert.equal(tracker.liveCwdForAgent(unknown), '');
    assert.equal(
      tracker.resolveWorkspaceId(unknown, { workspaces: [{ ...WS_A, sessionIds: ['sess-12'] }, WS_B] }),
      undefined,
    );
  } finally {
    tracker.dispose();
  }
});
