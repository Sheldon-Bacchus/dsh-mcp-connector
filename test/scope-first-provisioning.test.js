import test from 'node:test';
import assert from 'node:assert/strict';
import { createLazySpawnController } from '../lib/lazy-spawn.js';

function harness({ tools = [], provisionImpl, eligible, disableImpl, governed = false } = {}) {
  const toolNames = new Set(tools);
  const agents = [{ id: 'agent_a', ctx: { tools: { restrict: () => () => {} } } }];
  const agentsSvc = { list: () => agents };
  const toolsSvc = {
    definitions: () => [...toolNames].map((name) => ({ name })),
    guard: () => () => {},
    restrict: () => () => {},
  };
  const ctx = {
    tools: toolsSvc,
    on: () => () => {},
    inject(deps, cb) {
      const scope = { effect: (fn) => fn(), on: () => () => {} };
      if (deps.includes('agents')) scope.agents = agentsSvc;
      cb(scope);
      return () => {};
    },
  };
  const disabled = [];
  const controller = createLazySpawnController(ctx, {
    provision: provisionImpl ?? (async (record) => { toolNames.add(`mcp__${record.serverName}__ping`); }),
    disable: disableImpl ?? (async (record) => { disabled.push(record.key); }),
    isEligibleAtStartup: eligible,
    isGovernedByScope: () => governed,
    pollIntervalMs: 5,
    requestTimeoutMs: 300,
    idleGraceMs: 5,
    logger: { warn() {}, info() {} },
  });
  return { controller, toolNames, disabled };
}

const alwaysRecord = (over = {}) => ({ key: 'k1', serverName: 'srv', injectionMode: 'always', enabled: true, transport: 'stdio', ...over });
const sessionRecord = (over = {}) => ({ key: 'k2', serverName: 'srv2', injectionMode: 'session', enabled: true, transport: 'stdio', ...over });

test('P0: 资格门拒绝时 always 连接不在启动阶段供给，并记为受管延迟', () => {
  const { controller } = harness({ eligible: () => false, governed: true });
  const record = alwaysRecord();
  assert.equal(controller.shouldProvisionAtStartup(record), false);
  assert.equal(controller.isDeferred(record), true);
});

test('P0: 未注入资格门时 always 仍照旧供给（默认放行，不改变既有行为）', () => {
  const { controller } = harness({});
  const record = alwaysRecord();
  assert.equal(controller.shouldProvisionAtStartup(record), true);
  assert.equal(controller.isDeferred(record), false);
});

test('P0: 资格门不禁用 session 语义，session 仍只由工具级 override 决定', () => {
  const { controller } = harness({ eligible: () => true });
  const record = sessionRecord();
  assert.equal(controller.shouldProvisionAtStartup(record), false);
  assert.equal(controller.isDeferred(record), false);
});

test('P0: 资格门抛错时保守放行，不把已配置的连接静默摘掉', () => {
  const { controller } = harness({ eligible: () => { throw new Error('boom'); } });
  assert.equal(controller.shouldProvisionAtStartup(alwaysRecord()), true);
});

test('P0: 会话落进绑定后重新供给，受管标记保留以便后续回收', async () => {
  const { controller } = harness({ eligible: () => false, governed: true });
  const record = alwaysRecord();
  controller.shouldProvisionAtStartup(record);
  await controller.ensureDormantAtStartup(record);
  assert.equal(controller.isDormant(record), true);
  const result = await controller.ensureProvisioned(record);
  assert.equal(result.provisioned, true);
  assert.equal(controller.isDormant(record), false);
  assert.equal(controller.isDeferred(record), true);
});

test('P0: 受管 always 在失去合格会话后可立即回收', async () => {
  const { controller } = harness({ eligible: () => false, governed: true });
  const record = alwaysRecord();
  controller.shouldProvisionAtStartup(record);
  await controller.ensureProvisioned(record);
  const released = await controller.releaseIfIdle(record, { immediate: true });
  assert.equal(released.released, true);
  assert.equal(controller.isDormant(record), true);
});

test('P1: 未受管的 always 不因引用归零而释放，仍是常驻语义', async () => {
  const { controller } = harness({});
  const record = alwaysRecord();
  await controller.ensureProvisioned(record);
  const released = await controller.releaseIfIdle(record, { immediate: true });
  assert.deepEqual(released, { released: false, reason: 'always' });
  assert.equal(controller.isDormant(record), false);
});

test('P1: 切回 always 不解除对项目绑定的受管，会话退场后仍可回收', async () => {
  const { controller } = harness({ eligible: () => false, governed: true });
  const record = alwaysRecord();
  controller.shouldProvisionAtStartup(record);
  assert.equal(controller.isDeferred(record), true);
  await controller.onModeChanged({ ...record, injectionMode: 'always' });
  // 受管是策略状态：模式切回 always 只改变「要不要现在供给」，不改变「归不归门管」。
  assert.equal(controller.isDeferred(record), true);
  const released = await controller.releaseIfIdle(record, { immediate: true });
  assert.equal(released.released, true);
});

test('P1: 未受管的 always 切模式后仍是常驻语义', async () => {
  const { controller } = harness({ governed: false });
  const record = alwaysRecord();
  assert.equal(controller.shouldProvisionAtStartup(record), true);
  assert.equal(controller.isDeferred(record), false);
  await controller.onModeChanged({ ...record, injectionMode: 'always' });
  assert.equal(controller.isDeferred(record), false);
});
