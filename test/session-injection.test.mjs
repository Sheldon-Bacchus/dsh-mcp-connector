import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionToolInjectionController,
  normalizeInjectionMode,
} from '../lib/session-injection.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionHost(initialNames) {
  let names = [...initialNames];
  let definitionsCalls = 0;
  const guards = new Set();
  const listeners = new Map();
  const agents = [];
  const emit = (event, payload = {}) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const ctx = { tools: {
    definitions() { definitionsCalls += 1; return names.map((name) => ({ name })); },
    guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    restrict() {},
  } };
  const agentCtx = {
    agents: { list: () => [...agents] },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event).delete(listener);
    },
  };
  function makeAgent(id, workspaceId = 'workspace-a') {
    const restrictions = new Set();
    const agent = { id, workspaceId, restrictions, ctx: { tools: {
      restrict({ deny }) {
        const layer = new Set(deny);
        restrictions.add(layer);
        return () => restrictions.delete(layer);
      },
    } } };
    agents.push(agent);
    return agent;
  }
  return {
    ctx, agentCtx, agents, guards, emit, makeAgent,
    denied(agent) { return new Set([...agent.restrictions].flatMap((layer) => [...layer])); },
    setNames(next) { names = [...next]; emit('tools/change'); },
    get definitionsCalls() { return definitionsCalls; },
    resetDefinitionsCalls() { definitionsCalls = 0; },
  };
}

test('injectionMode 旧连接默认 always，未知值拒绝', () => {
  assert.equal(normalizeInjectionMode(), 'always');
  assert.equal(normalizeInjectionMode('session'), 'session');
  assert.throws(() => normalizeInjectionMode('keyword'), /不支持/);
});

test('按会话连接默认隐藏，精确激活仅影响当前 Agent', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const always = 'mcp__global__search';
  const host = sessionHost([read, write, always]);
  const first = host.makeAgent('first');
  const second = host.makeAgent('second');
  const records = [
    { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' },
    { key: 'global', name: 'Global', serverName: 'global', enabled: true, injectionMode: 'always' },
  ];
  let clock = 1_000;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => records,
    workspaceIdForAgent: (agent) => agent.workspaceId,
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);

  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);
  const preview = controller.previewActivation(first, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5,
  });
  assert.equal(preview.baseRevision, 0);
  assert.equal(preview.nextInferenceBoundary, true);
  assert.equal(controller.status(first).activeCount, 0, 'preview 不修改状态');

  const activated = controller.activate(first, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5,
    expectedRevision: preview.baseRevision, confirmed: true,
  });
  assert.equal(activated.revision, 1);
  assert.deepEqual([...host.denied(first)], [write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);

  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent: first }), undefined);
  assert.match(guard({ name: write, agent: first }), /未在当前会话激活/);
  assert.match(guard({ name: read, agent: second }), /未在当前会话激活/);
  assert.match(guard({ name: read }), /需要当前会话/);
  assert.equal(guard({ name: always }), undefined);

  clock += 5 * 60_000 + 1;
  controller.refresh();
  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.equal(controller.status(first).activeCount, 0);
  assert.equal(controller.status(first).revision, 2, '过期是一次显式状态变更');
  controller.dispose();
});

test('激活需要确认和最新 revision，且不能越过作用域或治理拒绝', () => {
  const allowed = 'mcp__acme__read';
  const governed = 'mcp__acme__delete';
  const host = sessionHost([allowed, governed]);
  const agent = host.makeAgent('agent', 'workspace-b');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  let visible = false;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    isRecordVisible: () => visible,
    isToolAllowed: (name) => name !== governed,
  });
  controller.mountAgents(host.agentCtx);

  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [allowed],
  }), /不属于当前工作区/);
  visible = true;
  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [governed],
  }), /治理策略拒绝/);
  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: ['mcp__acme__unknown'],
  }), /尚未观察/);
  const preview = controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [allowed],
  });
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: 0,
  }), /明确确认/);
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: 9, confirmed: true,
  }), /revision=0/);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [allowed], expectedRevision: preview.baseRevision, confirmed: true,
  });
  assert.throws(() => controller.deactivate(agent, { expectedRevision: 0 }), /revision=1/);
  const cleared = controller.deactivate(agent, { expectedRevision: 1 });
  assert.equal(cleared.activeCount, 0);
  controller.dispose();
});

test('tools/change 新工具保持隐藏、消失工具清理激活，不同 restriction 始终取交集', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const upstreamDeny = agent.ctx.tools.restrict({ deny: [read] });
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [read], '释放会话层不能释放上游拒绝');

  host.setNames([read, write]);
  // tools/change 走 50ms 固定窗口合并：窗口到期前可见性保持旧状态。
  assert.deepEqual([...host.denied(agent)], [read], '合并窗口内不做同步刷新');
  await sleep(120);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '新工具不继承旧激活');
  upstreamDeny();
  assert.deepEqual([...host.denied(agent)], [write]);

  host.setNames([write]);
  await sleep(120);
  const status = controller.status(agent);
  assert.equal(status.activeCount, 0);
  assert.equal(status.revision, 2, '已消失的精确工具激活被清理');
  controller.dispose();
});

test('Agent disposed 立即清理 restriction 与内存激活', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  host.agents.splice(host.agents.indexOf(agent), 1);
  host.emit('agent/disposed', { agent });
  assert.equal(agent.restrictions.size, 0);
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 1, confirmed: true,
  }), /缺少 Agent 会话上下文/, '销毁后的 Agent 即使带着旧 revision 也不能再取得授权');
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  }), /缺少 Agent 会话上下文/, '销毁后的 Agent 不能凭新 revision 重新激活');
  assert.equal(controller.status(agent).revision, 0, '销毁后不继承原会话 revision');
  controller.dispose();
});

test('tools/change 突发在 50ms 固定窗口内只刷新一次，窗口后重新武装', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  // 模拟冷启动 syncTools() 逐个注册：20 个事件同步到达。
  for (let i = 0; i < 20; i += 1) host.setNames([read, `mcp__acme__tool${i}`]);
  assert.equal(host.definitionsCalls, 0, '突发期间不做同步刷新');
  assert.deepEqual([...host.denied(agent)], [read], '窗口到期前可见性保持旧状态');
  // Fail-closed 不变量：合并窗口内 guard 仍在工具执行前同步拦截未激活工具。
  const guard = [...host.guards][0];
  assert.match(guard({ name: 'mcp__acme__tool0', agent }), /未在当前会话激活/);

  const deadline = Date.now() + 1000;
  while (host.definitionsCalls === 0 && Date.now() < deadline) await sleep(10);
  assert.equal(host.definitionsCalls, 1, '一次突发只触发一次合并刷新');
  assert.deepEqual([...host.denied(agent)].sort(), [read, 'mcp__acme__tool19'].sort());
  await sleep(120);
  assert.equal(host.definitionsCalls, 1, '窗口外无重复刷新');

  // 第二次突发在窗口结束后重新武装。
  host.resetDefinitionsCalls();
  host.setNames([read, 'mcp__acme__tool19', 'mcp__acme__tool20']);
  assert.equal(host.definitionsCalls, 0, '新窗口内不做同步刷新');
  const secondDeadline = Date.now() + 1000;
  while (host.definitionsCalls === 0 && Date.now() < secondDeadline) await sleep(10);
  assert.equal(host.definitionsCalls, 1, '第二次突发触发一次合并刷新');
  assert.deepEqual(
    [...host.denied(agent)].sort(),
    [read, 'mcp__acme__tool19', 'mcp__acme__tool20'].sort(),
  );
  controller.dispose();
});

test('窗口内持续到来的 tools/change 不会饿死刷新', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  // 每 30ms 到达一个事件，持续 300ms：固定窗口仍按窗口到期刷新，
  // trailing debounce 会在持续突发期间一次也不刷新。
  for (let i = 0; i < 10; i += 1) {
    host.setNames([read, `mcp__acme__tool${i}`]);
    await sleep(30);
  }
  assert.ok(host.definitionsCalls >= 2, `持续突发期间仍刷新，实际 ${host.definitionsCalls} 次`);
  controller.dispose();
});

test('显式 refresh 会消费待触发的合并窗口，不产生重复刷新', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  host.setNames([read, write]);
  assert.equal(host.definitionsCalls, 0, 'tools/change 只排队不刷新');
  controller.refresh();
  assert.equal(host.definitionsCalls, 1, '显式变更同步刷新');
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  await sleep(120);
  assert.equal(host.definitionsCalls, 1, '显式刷新后窗口不再触发第二次刷新');
  controller.dispose();
});

test('dispose 清理待触发的 tools/change 合并窗口', async () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  host.resetDefinitionsCalls();

  host.setNames([read, write]);
  controller.dispose();
  await sleep(120);
  assert.equal(host.definitionsCalls, 0, 'dispose 后窗口不再刷新');
  assert.deepEqual([...host.denied(agent)], [], 'dispose 释放 restriction');
});

test('窗口内工具消失后以同名重注册，旧激活失效（#292 回归）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [], '激活后工具可见');

  // 同一个 50ms 合并窗口内注销又重注册：窗口结束时工具名又出现，
  // 但旧激活不得继承给重注册后的工具。
  host.setNames([]);
  host.setNames([read]);
  await sleep(120);
  assert.deepEqual([...host.denied(agent)], [read], '窗口内消失重注册后旧激活失效');
  assert.equal(controller.status(agent).activeCount, 0);
  const guard = [...host.guards][0];
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  controller.dispose();
});

test('窗口内无关 tools/change 不影响已激活工具', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });

  for (let i = 0; i < 10; i += 1) host.setNames([read, `mcp__acme__tool${i}`]);
  await sleep(120);
  assert.deepEqual([...host.denied(agent)].sort(), ['mcp__acme__tool9']);
  assert.equal(controller.status(agent).activeCount, 1, '已激活工具在突发中保持激活');
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent }), undefined);
  controller.dispose();
});

test('窗口内工具消失后重注册，旧激活在定时器触发前已失效（#294 跟进）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent }), undefined, '激活后 guard 放行');

  // 同一个 50ms 合并窗口内注销又重注册：定时器尚未触发。
  host.setNames([]);
  host.setNames([read]);
  // 旧激活必须已经失效，guard 立即拦截；可见性仍按窗口批量，restriction
  // 要等窗口到期后才更新。
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.deepEqual([...host.denied(agent)], [], '窗口内可见性尚未刷新');
  await sleep(120);
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  assert.deepEqual([...host.denied(agent)], [read], '窗口到期后可见性也收回');
  assert.equal(controller.status(agent).activeCount, 0);
  controller.dispose();
});

test('窗口内用最新 revision 重新激活，刷新后新激活仍有效（#294 跟进）', async () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];

  host.setNames([]);
  host.setNames([read]);
  // 旧激活已立即失效。
  assert.match(guard({ name: read, agent }), /未在当前会话激活/);
  // 用最新 revision 重新确认激活（定时器尚未触发）：返回的 activated 与
  // activeCount 必须一致，不得出现 activated 含工具但 activeCount 为 0。
  const result = controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read],
    expectedRevision: controller.status(agent).revision, confirmed: true,
  });
  assert.deepEqual(result.activated, [read]);
  assert.equal(result.activeCount, 1);
  assert.equal(controller.status(agent).activeCount, 1);
  assert.equal(guard({ name: read, agent }), undefined);
  await sleep(120);
  assert.equal(controller.status(agent).activeCount, 1, '窗口到期后新激活仍有效');
  assert.deepEqual([...host.denied(agent)], []);
  assert.equal(guard({ name: read, agent }), undefined);
  controller.dispose();
});

test('单工具撤销（publicNames 精确指定）只移除目标工具，保留同会话其它授权与其它会话的授权', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const first = host.makeAgent('first');
  const second = host.makeAgent('second');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(first, {
    connectionKey: 'acme', publicNames: [read, write], expectedRevision: 0, confirmed: true,
  });
  controller.activate(second, {
    connectionKey: 'acme', publicNames: [read, write], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent: first }), undefined);
  assert.equal(guard({ name: write, agent: first }), undefined);

  const revoked = controller.deactivate(first, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: controller.status(first).revision,
  });
  assert.equal(revoked.changed, true);
  assert.deepEqual(controller.status(first).active.map((item) => item.publicName), [write]);
  assert.deepEqual(controller.status(second).active.map((item) => item.publicName).sort(), [read, write]);
  assert.match(guard({ name: read, agent: first }), /未在当前会话激活/);
  assert.equal(guard({ name: write, agent: first }), undefined);
  assert.equal(guard({ name: read, agent: second }), undefined);
  assert.equal(guard({ name: write, agent: second }), undefined);

  // 重复撤销同一工具不改动 revision，也不影响其它授权
  const before = controller.status(first).revision;
  const again = controller.deactivate(first, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: before,
  });
  assert.equal(again.changed, false);
  assert.equal(controller.status(first).revision, before);
  assert.deepEqual(controller.status(first).active.map((item) => item.publicName), [write]);

  // 全部撤销只针对 first，second 的授权保持不变
  controller.deactivate(first, { expectedRevision: controller.status(first).revision });
  assert.equal(controller.status(first).activeCount, 0);
  assert.equal(controller.status(second).activeCount, 2);
  controller.dispose();
});

test('父、子、兄弟会话授权相互隔离：派发、过期与销毁只影响目标 Agent', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const parent = host.makeAgent('parent');
  const child = host.makeAgent('child');
  const sibling = host.makeAgent('sibling');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  let clock = 1_000;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];

  controller.activate(parent, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5, expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(parent)], [write]);
  assert.deepEqual([...host.denied(child)].sort(), [read, write]);
  assert.deepEqual([...host.denied(sibling)].sort(), [read, write]);
  assert.equal(guard({ name: read, agent: parent }), undefined);
  assert.match(guard({ name: read, agent: child }), /未在当前会话激活/);
  assert.match(guard({ name: read, agent: sibling }), /未在当前会话激活/);
  assert.equal(controller.status(parent).revision, 1);
  assert.equal(controller.status(child).activeCount, 0);
  assert.equal(controller.status(sibling).revision, 0);

  controller.activate(child, {
    connectionKey: 'acme', publicNames: [write], ttlMinutes: 1, expectedRevision: 0, confirmed: true,
  });
  controller.activate(sibling, {
    connectionKey: 'acme', publicNames: [read], ttlMinutes: 5, expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(parent)], [write], '子会话的授权不回写到父会话');
  assert.deepEqual([...host.denied(child)], [read], '子会话只看到自己激活的 write');
  assert.deepEqual([...host.denied(sibling)], [write], '兄弟会话只看到自己激活的 read');
  assert.match(guard({ name: write, agent: parent }), /未在当前会话激活/);
  assert.equal(guard({ name: write, agent: child }), undefined);
  assert.match(guard({ name: read, agent: child }), /未在当前会话激活/);
  assert.equal(guard({ name: read, agent: sibling }), undefined);
  assert.match(guard({ name: write, agent: sibling }), /未在当前会话激活/);

  // 同一 session id 的另一个 Agent 对象（恢复/派生/仿冒）不继承授权。
  const namesake = host.makeAgent('parent');
  host.emit('agent/created', { agent: namesake });
  assert.deepEqual([...host.denied(namesake)].sort(), [read, write]);
  assert.match(guard({ name: read, agent: namesake }), /未在当前会话激活/);
  assert.equal(controller.status(namesake).activeCount, 0);

  // 过期只回收子会话的 1 分钟授权，父/兄弟的 5 分钟授权保留。
  clock += 60_001;
  controller.refresh();
  assert.deepEqual([...host.denied(child)].sort(), [read, write]);
  assert.equal(controller.status(child).activeCount, 0);
  assert.match(guard({ name: write, agent: child }), /未在当前会话激活/);
  assert.deepEqual([...host.denied(parent)], [write]);
  assert.equal(guard({ name: read, agent: parent }), undefined);
  assert.equal(guard({ name: read, agent: sibling }), undefined);

  // 销毁父会话只释放父会话的掩码与状态，子/兄弟会话授权不受影响。
  host.agents.splice(host.agents.indexOf(parent), 1);
  host.emit('agent/disposed', { agent: parent });
  assert.equal(parent.restrictions.size, 0);
  assert.match(guard({ name: read, agent: parent }), /未在当前会话激活或已过期/);
  assert.equal(controller.status(sibling).activeCount, 1);
  assert.equal(guard({ name: read, agent: sibling }), undefined);
  assert.deepEqual([...host.denied(sibling)], [write]);
  assert.match(guard({ name: write, agent: child }), /未在当前会话激活/);
  controller.dispose();
});

test('父会话已激活后新建的子/派生会话立即安装隐藏掩码，不继承父激活', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const parent = host.makeAgent('parent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(parent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(parent)], [write]);

  // 宿主先把新 Agent 放入 live 列表，再同步派发 agent/created。
  const child = host.makeAgent('child');
  host.emit('agent/created', { agent: child });
  assert.deepEqual([...host.denied(child)].sort(), [read, write], 'agent/created 立即刷新，不等待 tools/change 窗口');
  const guard = [...host.guards][0];
  assert.match(guard({ name: read, agent: child }), /未在当前会话激活/);
  assert.equal(guard({ name: read, agent: parent }), undefined);
  assert.equal(controller.status(child).activeCount, 0);
  assert.equal(controller.status(child).revision, 0);

  // 子会话自行确认激活 write 后也只影响子会话。
  controller.activate(child, {
    connectionKey: 'acme', publicNames: [write], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(child)], [read]);
  assert.deepEqual([...host.denied(parent)], [write]);
  assert.match(guard({ name: write, agent: parent }), /未在当前会话激活/);
  assert.equal(guard({ name: write, agent: child }), undefined);
  controller.dispose();
});

test('同名会话恢复/重建：新 Agent 实例不继承旧实例的激活与 revision', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const original = host.makeAgent('session-1');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(original, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];

  // 同一个 session id 的新 Agent 对象：即使立刻以 revision=1 的重放请求激活也必须失败。
  const resumed = host.makeAgent('session-1');
  host.emit('agent/created', { agent: resumed });
  assert.deepEqual([...host.denied(resumed)].sort(), [read, write]);
  assert.equal(controller.status(resumed).activeCount, 0);
  assert.equal(controller.status(resumed).revision, 0);
  assert.match(guard({ name: read, agent: resumed }), /未在当前会话激活/);
  assert.equal(guard({ name: read, agent: original }), undefined, '旧实例仍 live 时只对自己的对象生效');
  assert.throws(() => controller.activate(resumed, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 1, confirmed: true,
  }), /revision=0/, '恢复会话不能重放旧实例的 revision');

  host.agents.splice(host.agents.indexOf(original), 1);
  host.emit('agent/disposed', { agent: original });
  assert.equal(original.restrictions.size, 0);
  assert.match(guard({ name: read, agent: resumed }), /未在当前会话激活/);

  const activated = controller.activate(resumed, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.equal(activated.activeCount, 1);
  assert.deepEqual([...host.denied(resumed)], [write]);
  assert.equal(guard({ name: read, agent: resumed }), undefined);
  controller.dispose();
});

test('工作区作用域：不可见会话不能激活或执行，父授权不传给子，切换工作区即 fail closed', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const parent = host.makeAgent('parent', 'workspace-a');
  const child = host.makeAgent('child', 'workspace-a');
  const foreign = host.makeAgent('foreign', 'workspace-b');
  const record = {
    key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session', workspaceId: 'workspace-a',
  };
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    workspaceIdForAgent: (agent) => agent.workspaceId,
    isRecordVisible: (candidate, agent) => candidate.workspaceId === agent.workspaceId,
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  const input = { connectionKey: 'acme', publicNames: [read] };

  assert.throws(() => controller.previewActivation(foreign, input), /不属于当前工作区/);
  assert.throws(() => controller.activate(foreign, {
    ...input, expectedRevision: 0, confirmed: true,
  }), /不属于当前工作区/);
  assert.equal(controller.status(foreign).activeCount, 0);

  controller.activate(parent, { ...input, expectedRevision: 0, confirmed: true });
  assert.equal(guard({ name: read, agent: parent }), undefined);
  assert.match(guard({ name: read, agent: child }), /未在当前会话激活/);
  assert.match(guard({ name: read, agent: foreign }), /不属于当前工作区/);
  assert.deepEqual([...host.denied(foreign)].sort(), [read, write], '不可见会话同样不暴露该会话工具');

  // 子会话可以走自己的确认流程，但父会话的授权不构成它的激活。
  assert.equal(controller.previewActivation(child, input).baseRevision, 0);

  // Agent 切到别的工作区后：guard 先按当前工作区拒绝，不依赖掩码是否刷新。
  parent.workspaceId = 'workspace-b';
  assert.match(guard({ name: read, agent: parent }), /不属于当前工作区/);
  controller.refresh();
  assert.match(guard({ name: read, agent: parent }), /不属于当前工作区/);
  assert.equal(
    controller.status(parent, { workspaceId: 'workspace-b', visibleKeys: new Set() }).activeCount,
    0,
  );
  controller.dispose();
});

test('非 live Agent 的残留激活在 guard 立即失效，重新加入 live 列表也不复活旧授权', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.equal(guard({ name: read, agent }), undefined);

  // 未收到 disposal 事件（事件丢失或尚未投递），但 Agent 已不在 live 列表。
  host.agents.splice(host.agents.indexOf(agent), 1);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/, '残留激活不得让非 live 会话通过执行守卫');
  assert.throws(() => controller.previewActivation(agent, {
    connectionKey: 'acme', publicNames: [read],
  }), /缺少 Agent 会话上下文/);
  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 1, confirmed: true,
  }), /缺少 Agent 会话上下文/);

  controller.refresh();
  assert.deepEqual([...host.denied(agent)], [read], 'refresh 对非 live 不释放掩码，收紧为隐藏全部会话工具');
  assert.equal(agent.restrictions.size, 1);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.equal(controller.status(agent).revision, 0);

  // 同一实例在 refresh/agent/created 之前重新进入 live 列表也不复活旧授权，schema 仍隐藏。
  host.agents.push(agent);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.deepEqual([...host.denied(agent)], [read], '重新加入但未刷新时仍保持完整屏蔽');
  controller.refresh();
  assert.deepEqual([...host.denied(agent)], [read]);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.equal(controller.status(agent).revision, 0);

  // 只有真正的 disposed 事件才释放 restriction。
  host.emit('agent/disposed', { agent });
  assert.equal(agent.restrictions.size, 0, 'disposed 事件释放 restriction');
  controller.dispose();
});

test('TTL 定时到期且 agents.list 读取失败：过期工具立即隐藏并重排下一个到期', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  let clock = 1_000;
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    now: () => clock,
    logger: { warn: (message) => warnings.push(message) },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    controller.mountAgents(host.agentCtx);
    const guard = [...host.guards][0];
    controller.activate(agent, {
      connectionKey: 'acme', publicNames: [read], ttlMinutes: 1, expectedRevision: 0, confirmed: true,
    });
    controller.activate(agent, {
      connectionKey: 'acme', publicNames: [write], ttlMinutes: 5, expectedRevision: 1, confirmed: true,
    });
    assert.equal(guard({ name: read, agent }), undefined);
    assert.equal(guard({ name: write, agent }), undefined);
    assert.deepEqual([...host.denied(agent)], [], '两个工具都在有效期内时无会话掩码');

    const originalList = host.agentCtx.agents.list;
    host.agentCtx.agents.list = () => { throw new Error('list unavailable'); };
    try {
      // 1 分钟 TTL 到期：定时器回调调用 refresh，但 list 失败。
      clock += 60_001;
      mock.timers.tick(60_001);
      assert.ok(warnings.some((message) => /read live agents failed/.test(message)), '定时回调里的失败不冒出');
      assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'list 失败时过期 read 立即从 schema 隐藏（write 也暂不可确认）');
      assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
      assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/, 'list 失败时执行守卫对未过期工具同样 fail closed');

      // 5 分钟 TTL 到期的剩余定时器仍须被重排并被触发。
      clock += 240_000;
      mock.timers.tick(240_000);
      assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
    } finally {
      host.agentCtx.agents.list = originalList;
    }
    controller.refresh();
    assert.deepEqual([...host.denied(agent)].sort(), [read, write], '恢复可读后过期激活仍保持隐藏');
    assert.equal(controller.status(agent).activeCount, 0);
    assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/);
  } finally {
    controller.dispose();
    mock.timers.reset();
  }
});

test('dropResidue 重装 restriction 失败：执行守卫仍拒绝，但旧掩码会暂时暴露已激活工具（宿主限制）', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  const input = { connectionKey: 'acme', publicNames: [read] };
  controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true });
  assert.deepEqual([...host.denied(agent)], [write]);

  const originalRestrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = () => { throw new Error('restrict unavailable'); };
  try {
    host.agents.splice(host.agents.indexOf(agent), 1);
    assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
    assert.ok(warnings.some((message) => /restrict agent .* failed/.test(message)));
    assert.deepEqual([...host.denied(agent)], [write], 'restrict 失败时旧掩码保留：已激活 read 仍对 schema 可见');
    assert.equal(agent.restrictions.size, 1, '旧 restriction 层仍在');
    assert.equal(controller.status(agent).activeCount, 0, '内存授权已撤销');
  } finally {
    agent.ctx.tools.restrict = originalRestrict;
  }
  // 恢复后下一次 refresh/守卫观察可重试收紧（此处 refresh 重装全掩码）。
  controller.refresh();
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'restrict 恢复后重试收紧成功');
  controller.dispose();
});

test('观察到 non-live 立即撤销残留授权并保留完整 deny 掩码：重新加入不自复活、不暴露 schema', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  const input = { connectionKey: 'acme', publicNames: [read] };

  controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true });
  assert.equal(guard({ name: read, agent }), undefined);
  assert.deepEqual([...host.denied(agent)], [write], '激活后仅隐藏未激活的 write');

  // guard 观察到 non-live：立即撤销 state，且掩码收紧为隐藏全部会话工具，不得释放。
  host.agents.splice(host.agents.indexOf(agent), 1);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '撤权立即收紧 deny 掩码，覆盖曾激活的 read');
  assert.equal(controller.status(agent).activeCount, 0);
  assert.equal(controller.status(agent).revision, 0);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'status 观察路径同样保留完整掩码');

  // 同一对象在 refresh/agent/created 之前回到 live 列表：授权不复活，schema 也不暴露。
  host.agents.push(agent);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/, '重新加入不会自复活');
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '重新加入后仍保持完整屏蔽');
  assert.throws(() => controller.activate(agent, { ...input, expectedRevision: 1, confirmed: true }), /revision=0/);
  controller.refresh();
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'refresh 后仍是默认隐藏全部会话工具');

  // status 的观察路径：重新激活后移出列表，不等 refresh。
  controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true });
  assert.equal(guard({ name: read, agent }), undefined);
  assert.deepEqual([...host.denied(agent)], [write]);
  host.agents.splice(host.agents.indexOf(agent), 1);
  assert.equal(controller.status(agent).activeCount, 0, 'status 不再报告非 live 实例的残留激活');
  assert.equal(controller.status(agent).revision, 0);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'status 观察到 non-live 保留并收紧掩码');
  host.agents.push(agent);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);

  // preview/activationPlan 的观察路径：refresh 后重新激活，再移出列表请求激活。
  controller.refresh();
  controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true });
  host.agents.splice(host.agents.indexOf(agent), 1);
  assert.throws(() => controller.previewActivation(agent, input), /缺少 Agent 会话上下文/);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '激活计划观察到 non-live 保留并收紧掩码');
  assert.equal(controller.status(agent).activeCount, 0);
  host.agents.push(agent);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);

  // 真正销毁时可靠释放 restriction，且已销毁 Agent 的 status 不会重装掩码。
  host.emit('agent/disposed', { agent });
  assert.equal(agent.restrictions.size, 0, 'disposed 事件完整释放 restriction');
  host.agents.splice(host.agents.indexOf(agent), 1);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.equal(agent.restrictions.size, 0, '已销毁 Agent 的 status 不再重装掩码');
  controller.dispose();
});

test('agents.list 同步抛错或返回非数组：guard 拒绝而不抛出，refresh/status/preview 安全回退', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  const input = { connectionKey: 'acme', publicNames: [read] };
  controller.activate(agent, { ...input, expectedRevision: 0, confirmed: true });
  assert.equal(guard({ name: read, agent }), undefined);
  assert.deepEqual([...host.denied(agent)], [write]);

  const originalList = host.agentCtx.agents.list;
  host.agentCtx.agents.list = () => { throw new Error('list unavailable'); };
  try {
    let verdict;
    assert.doesNotThrow(() => { verdict = guard({ name: read, agent }); }, 'guard 不把 list 异常抛给宿主');
    assert.match(verdict, /未在当前会话激活或已过期/, '无法确认 live 时 fail closed');
    assert.doesNotThrow(() => controller.refresh(), 'refresh 不让 list 异常冒出事件回调');
    assert.doesNotThrow(() => controller.status(agent), 'status 不让 list 异常冒出');
    assert.equal(controller.status(agent).activeCount, 1, '暂时读不到列表不误删仍在内存的授权');
    assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'list 不可确认期间收紧掩码，不暴露任何会话工具');
    assert.doesNotThrow(() => controller.capabilities(), 'capabilities 不让 list 异常冒出');
    assert.equal(controller.capabilities().activeAgents, 0, '读不到 live 数时回退为 0');
    assert.throws(() => controller.previewActivation(agent, input), /缺少 Agent 会话上下文/);
    assert.throws(() => controller.activate(agent, {
      ...input, expectedRevision: 1, confirmed: true,
    }), /缺少 Agent 会话上下文/);
    assert.ok(warnings.some((message) => /read live agents failed/.test(message)));

    host.agentCtx.agents.list = () => undefined;
    let nonArrayVerdict;
    assert.doesNotThrow(() => { nonArrayVerdict = guard({ name: read, agent }); });
    assert.match(nonArrayVerdict, /未在当前会话激活或已过期/, 'list 返回非数组同样 fail closed');
  } finally {
    host.agentCtx.agents.list = originalList;
  }

  // 列表恢复可读后 refresh 重新核对：未过期的授权恢复可见，掩码与状态一致。
  controller.refresh();
  assert.equal(guard({ name: read, agent }), undefined);
  assert.deepEqual([...host.denied(agent)], [write]);
  assert.equal(controller.status(agent).activeCount, 1);
  controller.dispose();
});

test('status 在 live 列表恢复后修复单个有效激活的全屏蔽', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true });
  const originalList = host.agentCtx.agents.list;
  host.agentCtx.agents.list = () => { throw new Error('list unavailable'); };
  const guard = [...host.guards][0];
  controller.status(agent);
  assert.deepEqual([...host.denied(agent)], [read]);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  host.agentCtx.agents.list = originalList;
  const status = controller.status(agent);
  assert.deepEqual([...host.denied(agent)], []);
  assert.equal(status.activeCount, 1);
  assert.equal(status.maskSynchronized, true);
  assert.equal(status.partial, false);
  assert.equal(guard({ name: read, agent }), undefined);
  controller.dispose();
});

test('status 恢复时只解除有效激活，限制安装失败则保留旧掩码并重试', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true });
  const guard = [...host.guards][0];
  const originalList = host.agentCtx.agents.list;
  host.agentCtx.agents.list = () => null;
  controller.status(agent);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  host.agentCtx.agents.list = originalList;
  const originalRestrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = () => { throw new Error('restrict unavailable'); };
  const failed = controller.status(agent);
  assert.equal(failed.partial, true);
  assert.equal(failed.restrictionPending, true);
  assert.equal(failed.maskSynchronized, false);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/);
  agent.ctx.tools.restrict = originalRestrict;
  const recovered = controller.status(agent);
  assert.deepEqual([...host.denied(agent)], [write]);
  assert.equal(recovered.restrictionPending, false);
  assert.equal(recovered.maskSynchronized, true);
  assert.equal(recovered.partial, false);
  assert.equal(guard({ name: read, agent }), undefined);
  assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/);
  controller.dispose();
});

test('status 安装掩码时同步重入撤销：旧快照不能覆盖新掩码或留下孤儿层', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  let clock = 1_000;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read], ttlMinutes: 1, expectedRevision: 0, confirmed: true });
  controller.activate(agent, { connectionKey: 'acme', publicNames: [write], ttlMinutes: 5, expectedRevision: 1, confirmed: true });
  assert.deepEqual([...host.denied(agent)], []);
  clock += 60_001;
  const originalRestrict = agent.ctx.tools.restrict;
  let reentered = false;
  agent.ctx.tools.restrict = (input) => {
    if (!reentered) {
      reentered = true;
      controller.deactivate(agent, { publicNames: [write], expectedRevision: 3 });
    }
    return originalRestrict(input);
  };
  const guard = [...host.guards][0];
  controller.status(agent);
  assert.equal(reentered, true);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], '重入后两个失效授权都被遮罩');
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/);
  agent.ctx.tools.restrict = originalRestrict;
  const reconciled = controller.status(agent);
  assert.equal(reconciled.activeCount, 0);
  assert.equal(reconciled.maskSynchronized, true);
  assert.equal(reconciled.restrictionPending, false);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read, write], expectedRevision: 4, confirmed: true });
  assert.deepEqual([...host.denied(agent)], [], '重新激活后没有失去跟踪的孤儿 restriction');
  assert.equal(agent.restrictions.size, 0);
  assert.equal(guard({ name: read, agent }), undefined);
  assert.equal(guard({ name: write, agent }), undefined);
  controller.dispose();
});

test('restriction 回调同步重入 status 不递归且最终隐藏新工具', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  let clock = 0;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read], ttlMinutes: 1, expectedRevision: 0, confirmed: true });
  const originalRestrict = agent.ctx.tools.restrict;
  let calls = 0;
  agent.ctx.tools.restrict = (input) => {
    calls += 1;
    if (calls === 1) controller.status(agent);
    return originalRestrict(input);
  };
  clock = 60_001;
  const result = controller.status(agent);
  assert.ok(calls >= 1 && calls <= 2);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  assert.equal(result.maskSynchronized, true);
  assert.match([...host.guards][0]({ name: write, agent }), /未在当前会话激活或已过期/);
  controller.dispose();
});

test('restrict 同步触发 tools/change 时新工具不得遗漏', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const extra = 'mcp__acme__extra';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  let clock = 0;
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
    now: () => clock,
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, { connectionKey: 'acme', publicNames: [read], ttlMinutes: 1, expectedRevision: 0, confirmed: true });
  const originalRestrict = agent.ctx.tools.restrict;
  let changed = false;
  agent.ctx.tools.restrict = (input) => {
    if (!changed) { changed = true; host.setNames([read, write, extra]); }
    return originalRestrict(input);
  };
  clock = 60_001;
  controller.status(agent);
  assert.equal(changed, true);
  assert.deepEqual([...host.denied(agent)].sort(), [extra, read, write]);
  assert.match([...host.guards][0]({ name: extra, agent }), /未在当前会话激活或已过期/);
  assert.equal(controller.status(agent).maskSynchronized, true);
  controller.dispose();
});

test('双 Agent restriction 自发通知不丢掩码，重入同名注销重注册仍撤销授权', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const first = host.makeAgent('first');
  const second = host.makeAgent('second');
  let injectReplacement = false;
  for (const agent of [first, second]) {
    const original = agent.ctx.tools.restrict;
    agent.ctx.tools.restrict = (input) => {
      const dispose = original(input);
      host.emit('tools/change');
      if (injectReplacement) {
        injectReplacement = false;
        host.setNames([write]);
        host.setNames([read, write]);
      }
      return () => { dispose(); host.emit('tools/change'); };
    };
  }
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);
  assert.equal(controller.capabilities().restrictedAgents, 2);
  controller.activate(first, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true });
  assert.deepEqual([...host.denied(first)], [write]);
  assert.deepEqual([...host.denied(second)].sort(), [read, write]);
  injectReplacement = true;
  controller.activate(second, { connectionKey: 'acme', publicNames: [write], expectedRevision: 0, confirmed: true });
  const guard = [...host.guards][0];
  assert.match(guard({ name: read, agent: first }), /未在当前会话激活或已过期/);
  controller.refresh();
  assert.deepEqual([...host.denied(first)].sort(), [read, write]);
  assert.deepEqual([...host.denied(second)], [read]);
  assert.equal(controller.status(first).maskSynchronized, true);
  assert.equal(controller.status(second).maskSynchronized, true);
  controller.dispose();
});

test('restriction dispose 抛错后不误报同步并可重试', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const originalRestrict = agent.ctx.tools.restrict;
  let fail = true;
  agent.ctx.tools.restrict = (input) => {
    const dispose = originalRestrict(input);
    return () => { if (fail) throw new Error('dispose unavailable'); dispose(); };
  };
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  const result = controller.activate(agent, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true });
  assert.equal(result.partial, true);
  assert.deepEqual([...host.denied(agent)], [read]);
  assert.equal(controller.status(agent).maskSynchronized, false);
  fail = false;
  assert.equal(controller.status(agent).maskSynchronized, true);
  assert.deepEqual([...host.denied(agent)], []);
  controller.dispose();
});

test('Agent 销毁时 disposer 同步重入销毁事件不会重复调用', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const originalRestrict = agent.ctx.tools.restrict;
  let calls = 0;
  agent.ctx.tools.restrict = (input) => {
    const dispose = originalRestrict(input);
    return () => { calls += 1; host.emit('agent/disposed', { agent }); dispose(); };
  };
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  host.emit('agent/disposed', { agent });
  assert.equal(calls, 1);
  assert.equal(agent.restrictions.size, 0);
  controller.dispose();
});

test('Agent 销毁时重试此前失败的 restriction disposer', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const originalRestrict = agent.ctx.tools.restrict;
  let fail = true;
  agent.ctx.tools.restrict = (input) => {
    const dispose = originalRestrict(input);
    return () => { if (fail) throw new Error('dispose unavailable'); dispose(); };
  };
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  assert.equal(controller.activate(agent, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true }).partial, true);
  assert.deepEqual([...host.denied(agent)], [read]);
  fail = false;
  host.emit('agent/disposed', { agent });
  assert.deepEqual([...host.denied(agent)], []);
  controller.dispose();
  assert.equal(agent.restrictions.size, 0);
});

test('deactivate 后 agents.list 与工具清单同时读取失败：刚撤销的工具仍被收紧的掩码隐藏', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [write]);

  const originalList = host.agentCtx.agents.list;
  const originalDefinitions = host.ctx.tools.definitions;
  host.agentCtx.agents.list = () => { throw new Error('list unavailable'); };
  host.ctx.tools.definitions = () => { throw new Error('definitions unavailable'); };
  try {
    // deactivate 先删激活再 refresh；refresh 里 list 失败且工具清单也失败，
    // 但被撤销的 read 必须已经在 pendingDenied 中，不能被丢失。
    const result = controller.deactivate(agent, { expectedRevision: 1 });
    assert.equal(result.changed, true);
    assert.equal(result.mutationRevision, 2);
    assert.equal(result.partial, true);
    assert.equal(result.statusUnavailable, true);
    assert.equal(result.activeCount, undefined);
    assert.deepEqual([...host.denied(agent)].sort(), [read, write], '撤销名不因双重读取失败而从掩码丢失');
    assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
    assert.ok(warnings.some((message) => /read Host tools failed/.test(message)));
  } finally {
    host.agentCtx.agents.list = originalList;
    host.ctx.tools.definitions = originalDefinitions;
  }

  controller.refresh();
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  const state = controller.status(agent);
  assert.equal(state.activeCount, 0);
  assert.equal(state.revision, 2, '撤销已记入 revision');
  controller.dispose();
});

test('activate 修改后工具清单不可读仍返回变更记录而不伪造状态', () => {
  const name = 'mcp__acme__read';
  const host = sessionHost([name]);
  const agent = host.makeAgent('agent');
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [{ key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' }],
  });
  controller.mountAgents(host.agentCtx);
  const original = host.ctx.tools.definitions;
  let calls = 0;
  host.ctx.tools.definitions = () => {
    if (++calls > 1) throw new Error('definitions unavailable');
    return original();
  };
  try {
    const result = controller.activate(agent, { connectionKey: 'acme', publicNames: [name], expectedRevision: 0, confirmed: true });
    assert.equal(result.partial, true);
    assert.equal(result.statusUnavailable, true);
    assert.equal(result.mutationRevision, 1);
    assert.deepEqual(result.activated, [name]);
    assert.equal(result.activeCount, undefined);
  } finally {
    host.ctx.tools.definitions = original;
    controller.dispose();
  }
});

test('live 为空但仍有非 live 已跟踪 Agent：refresh 仍枚举工具，新出现的会话工具被屏蔽', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [], '唯一工具已激活时无会话掩码');

  // Agent 离开 live 列表（未收到 disposed），此时新增一个会话工具。
  host.agents.splice(host.agents.indexOf(agent), 1);
  host.setNames([read, write]);
  controller.refresh();
  const guard = [...host.guards][0];
  assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'live 为空也必须枚举新工具并收紧非 live Agent 的掩码');
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
  assert.match(guard({ name: write, agent }), /未在当前会话激活或已过期/);
  assert.equal(controller.status(agent).activeCount, 0);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  controller.dispose();
});

test('live refresh 中 restrict 首次失败：status 重试收紧撤销掩码，且 pending 不阻断合法重新激活', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [write]);

  const originalRestrict = agent.ctx.tools.restrict;
  let failNext = true;
  agent.ctx.tools.restrict = (input) => {
    if (failNext) {
      failNext = false;
      throw new Error('restrict transient');
    }
    return originalRestrict(input);
  };
  try {
    const result = controller.deactivate(agent, { expectedRevision: 1 });
    assert.equal(result.changed, true);
    assert.equal(result.activeCount, 0);
    assert.equal(result.partial, false);
    assert.equal(result.restrictionPending, false);
    assert.equal(result.maskSynchronized, true);
    assert.deepEqual([...host.denied(agent)].sort(), [read, write], 'status 重试后掩码收紧');
    assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
    assert.ok(warnings.some((message) => /restrict agent .* failed/.test(message)));
    assert.doesNotThrow(() => controller.status(agent));
    assert.deepEqual([...host.denied(agent)].sort(), [read, write], '掩码已同时刻，无待重试残留');
  } finally {
    agent.ctx.tools.restrict = originalRestrict;
  }

  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 2, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [write], '重新激活后只隐藏未激活工具');
  assert.equal(guard({ name: read, agent }), undefined);
  assert.equal(controller.status(agent).activeCount, 1);
  controller.dispose();
});

test('显式 refresh 中 restrict 首次失败：pending 保留，status 重试后收紧掩码', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], []);

  const originalRestrict = agent.ctx.tools.restrict;
  let failNext = true;
  agent.ctx.tools.restrict = (input) => {
    if (failNext) {
      failNext = false;
      throw new Error('restrict transient');
    }
    return originalRestrict(input);
  };
  try {
    host.setNames([read, write]);
    controller.refresh();
    assert.deepEqual([...host.denied(agent)], [], '首次失败时宿主尚无新掩码（已知限制）');
    controller.status(agent);
    assert.deepEqual([...host.denied(agent)], [write], 'status 重试安装新工具掩码');
    assert.equal(controller.status(agent).restrictionPending, false);
    assert.equal(controller.status(agent).maskSynchronized, true);
    assert.ok(warnings.some((message) => /restrict agent .* failed/.test(message)));
  } finally {
    agent.ctx.tools.restrict = originalRestrict;
  }
  controller.dispose();
});

test('restrict 连续失败：pending 保留供重试，恢复后重新激活不被阻断且清理 pending', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const warnings = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => [record],
    logger: { warn: (message) => warnings.push(message) },
  });
  controller.mountAgents(host.agentCtx);
  const guard = [...host.guards][0];
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });

  const originalRestrict = agent.ctx.tools.restrict;
  let failing = true;
  agent.ctx.tools.restrict = (input) => {
    if (failing) throw new Error('restrict persistent');
    return originalRestrict(input);
  };
  try {
    const result = controller.deactivate(agent, { expectedRevision: 1 });
    assert.equal(result.changed, true);
    assert.equal(result.activeCount, 0);
    assert.equal(result.partial, true, '掩码未同步时必须明确标记 partial');
    assert.equal(result.restrictionPending, true);
    assert.equal(result.maskSynchronized, false);
    // 已知限制：restrict 持续失败时宿主旧 schema 无法原子收紧；guard 仍拒，status 保留 pending。
    assert.deepEqual([...host.denied(agent)], [write]);
    assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/);
    assert.ok(warnings.filter((message) => /restrict agent .* failed/.test(message)).length >= 2);
  } finally {
    agent.ctx.tools.restrict = originalRestrict;
  }

  const reactivated = controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 2, confirmed: true,
  });
  assert.equal(reactivated.partial, false, '重激活同步掩码后不再 partial');
  assert.deepEqual([...host.denied(agent)], [write], '合法重新激活不被 pending 阻断');
  assert.equal(guard({ name: read, agent }), undefined);
  assert.equal(controller.status(agent).activeCount, 1);
  controller.dispose();
});

test('同名连接替换（connectionKey 变化）且 refresh 尚未运行：guard 立即拒绝旧激活', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  let records = [{ key: 'acme-1', name: 'Acme 1', serverName: 'acme', enabled: true, injectionMode: 'session' }];
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => records });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme-1', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  const guard = [...host.guards][0];
  assert.equal(guard({ name: read, agent }), undefined);

  // 同 serverName 替换为另一个 connectionKey，refresh 尚未执行。
  records = [{ key: 'acme-2', name: 'Acme 2', serverName: 'acme', enabled: true, injectionMode: 'session' }];
  assert.match(guard({ name: read, agent }), /未在当前会话激活或已过期/, '旧连接的激活不能放行同名新连接');
  assert.equal(controller.inspect(read, agent).active, false);
  controller.dispose();
});

test('visible() 返回冲突候选对象（非稳定工具定义）时 activate 拒绝，不写入瞬时失效激活', () => {
  const read = 'mcp__acme__read';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  host.ctx.tools.visible = () => new Map([[read, { definitions: [{ name: read }, { name: read }] }]]);
  delete host.ctx.tools.definitions;
  host.ctx.tools.names = () => new Set([read]);
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);

  assert.throws(() => controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  }), /Host 工具名称读取失败/);
  assert.equal(controller.status(agent).revision, 0, '冲突工具激活失败不得推进 revision 或写入状态');
  assert.equal(controller.status(agent).activeCount, 0);
  controller.dispose();
});

test('合并窗口内 status 已同步收紧旧掩码后清理 deferredDenied，不误报 partial', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read, write]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], [write]);

  // 窗口内 read 消失又同名重注册；current 仍有 [write]，status 会同步收紧到 [read, write]。
  host.setNames([write]);
  host.setNames([read, write]);
  const detail = controller.status(agent);
  assert.deepEqual([...host.denied(agent)].sort(), [read, write]);
  assert.equal(detail.activeCount, 0);
  assert.equal(detail.restrictionPending, false);
  assert.equal(detail.maskSynchronized, true);
  assert.equal(detail.partial, false);
  controller.dispose();
});

test('无当前掩码的 live Agent 在新会话工具出现或模式切换时 status 立即补齐掩码与同步状态', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const host = sessionHost([read]);
  const agent = host.makeAgent('agent');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'always' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  assert.deepEqual([...host.denied(agent)], []);

  // 模式切为 session 但尚未 refresh：status 不得在无掩码时误报已同步，应立即补齐掩码。
  record.injectionMode = 'session';
  const detail = controller.status(agent);
  assert.deepEqual([...host.denied(agent)], [read]);
  assert.equal(detail.maskSynchronized, true);
  assert.equal(detail.partial, false);

  // 全部工具激活（无当前掩码）后若异步工具清单尚未交付 tools/change，status 也应补齐新工具掩码。
  controller.activate(agent, {
    connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true,
  });
  assert.deepEqual([...host.denied(agent)], []);
  const originalDefinitions = host.ctx.tools.definitions;
  host.ctx.tools.definitions = () => [{ name: read }, { name: write }];
  try {
    const nextDetail = controller.status(agent);
    assert.deepEqual([...host.denied(agent)], [write]);
    assert.equal(nextDetail.maskSynchronized, true);
    assert.equal(nextDetail.partial, false);
  } finally {
    host.ctx.tools.definitions = originalDefinitions;
  }
  controller.dispose();
});

test('双 Agent refresh 中首个 Agent 触发新增工具、销毁次 Agent 或重入 forgetConnection 时状态一致不漏掩码', () => {
  const read = 'mcp__acme__read';
  const write = 'mcp__acme__write';
  const extra = 'mcp__acme__extra';
  const host = sessionHost([read, write]);
  const first = host.makeAgent('first');
  const second = host.makeAgent('second');
  const record = { key: 'acme', name: 'Acme', serverName: 'acme', enabled: true, injectionMode: 'session' };
  const controller = createSessionToolInjectionController(host.ctx, { getRecords: () => [record] });
  controller.mountAgents(host.agentCtx);
  controller.activate(first, { connectionKey: 'acme', publicNames: [read], expectedRevision: 0, confirmed: true });
  controller.activate(second, { connectionKey: 'acme', publicNames: [write], expectedRevision: 0, confirmed: true });

  // 1) first 的 restrict 同步新增 extra，second 不能拿着旧快照漏掉 extra。
  const originalFirstRestrict = first.ctx.tools.restrict;
  let injectExtra = true;
  first.ctx.tools.restrict = (input) => {
    if (injectExtra) {
      injectExtra = false;
      host.setNames([read, write, extra]);
    }
    return originalFirstRestrict(input);
  };
  controller.deactivate(first, { publicNames: [read], expectedRevision: 1 });
  assert.deepEqual([...host.denied(first)].sort(), [extra, read, write]);
  assert.deepEqual([...host.denied(second)].sort(), [extra, read], 'second 也必须在同一 refresh 收紧新工具');
  first.ctx.tools.restrict = originalFirstRestrict;

  // 2) second 的 restrict 同步撤销 first（forgetConnection），first 即使此前已处理也要收紧。
  controller.activate(first, { connectionKey: 'acme', publicNames: [read], expectedRevision: 2, confirmed: true });
  const originalSecondRestrict = second.ctx.tools.restrict;
  let triggerForget = true;
  second.ctx.tools.restrict = (input) => {
    if (triggerForget) {
      triggerForget = false;
      controller.forgetConnection('acme');
    }
    return originalSecondRestrict(input);
  };
  controller.deactivate(second, { publicNames: [write], expectedRevision: 1 });
  assert.deepEqual([...host.denied(first)].sort(), [extra, read, write], '重入 forgetConnection 后 first 掩码必须同步收紧');
  assert.equal(controller.status(first).maskSynchronized, true);
  second.ctx.tools.restrict = originalSecondRestrict;

  // 3) first 的 restrict 同步销毁 second，refresh 不得在已销毁的 second 上重装掩码或泄露 dirty。
  const originalFirstRestrictDispose = first.ctx.tools.restrict;
  let disposeSecond = true;
  first.ctx.tools.restrict = (input) => {
    if (disposeSecond) {
      disposeSecond = false;
      host.agents.splice(host.agents.indexOf(second), 1);
      host.emit('agent/disposed', { agent: second });
    }
    return originalFirstRestrictDispose(input);
  };
  controller.activate(first, { connectionKey: 'acme', publicNames: [read], expectedRevision: 4, confirmed: true });
  assert.equal(second.restrictions.size, 0, '已销毁的 second 不得被 refresh 重新安装掩码');
  assert.equal(controller.capabilities().restrictedAgents, 1);
  assert.equal(controller.status(second).restrictionPending, false);
  first.ctx.tools.restrict = originalFirstRestrictDispose;
  controller.dispose();
});
