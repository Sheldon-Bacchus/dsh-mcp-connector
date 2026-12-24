import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionToolInjectionController } from '../lib/session-injection.js';
import {
  parseMcpCommandTokens,
  registerSlashMcp,
  resolveMcpTargets,
  toolsByConnection,
} from '../lib/slash-mcp.js';

const OBSERVED = [
  'mcp__tmdb__search',
  'mcp__tmdb__detail',
  'mcp__tmdb__secret',
  'mcp__film-studio__list',
  'mcp__biomcp__get',
  'mcp__pubmed__search',
  'mcp__special__ping',
  'mcp__yt-dlp__info',
];

const RECORDS = [
  { key: 'conn_tmdb', name: 'TMDB', serverName: 'tmdb', enabled: true, injectionMode: 'session' },
  { key: 'conn_film', name: 'Film Studio', serverName: 'film-studio', enabled: true, injectionMode: 'session' },
  { key: 'conn_bio', name: 'BioMCP', serverName: 'biomcp', enabled: true, injectionMode: 'always' },
  { key: 'conn_crawl', name: 'Crawl4AI', serverName: 'crawl4ai', enabled: true, injectionMode: 'session' },
  { key: 'conn_pubmed', name: 'PubMed', serverName: 'pubmed', enabled: true, injectionMode: 'session' },
  { key: 'conn_special', name: 'Special', serverName: 'special', enabled: true, injectionMode: 'session' },
  { key: 'conn_yt', name: 'yt-dlp', serverName: 'yt-dlp', enabled: false, injectionMode: 'session' },
];

function makeHost(observedNames = OBSERVED) {
  let observed = [...observedNames];
  const guards = new Set();
  const agents = [];
  const listeners = new Map();
  const emit = (event, payload = {}) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const ctx = { tools: {
    definitions() { return observed.map((name) => ({ name })); },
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
    setObserved(next) { observed = [...next]; emit('tools/change'); },
  };
}

function isRecordVisible(record, agent) {
  if (record.serverName === 'pubmed') return agent.workspaceId === 'workspace-b';
  if (record.serverName === 'special') return agent.workspaceId === 'workspace-b';
  return true;
}

const isToolAllowed = (publicName) => publicName !== 'mcp__tmdb__secret';

function setup() {
  const host = makeHost();
  const first = host.makeAgent('first', 'workspace-a');
  const second = host.makeAgent('second', 'workspace-a');
  const specialist = host.makeAgent('specialist', 'workspace-b');
  const clock = { now: 1_000_000 };
  const notifications = [];
  const controller = createSessionToolInjectionController(host.ctx, {
    getRecords: () => RECORDS,
    workspaceIdForAgent: (agent) => agent.workspaceId,
    isRecordVisible,
    isToolAllowed,
    now: () => clock.now,
  });
  controller.mountAgents(host.agentCtx);

  let definition = null;
  const childDisposers = [];
  const ctx = {
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['commands']);
      const scope = {
        effect(fn) {
          const dispose = fn();
          if (typeof dispose === 'function') childDisposers.push(dispose);
          return dispose;
        },
        commands: {
          register(candidate) {
            assert.equal(definition, null, 'command registered only once');
            definition = candidate;
            return () => { definition = null; };
          },
        },
      };
      return callback(scope);
    },
  };
  const unregister = registerSlashMcp(ctx, {
    sessionInjection: controller,
    getRecords: () => RECORDS,
    isRecordVisible,
    getDescriptors: () => [],
    readObservedNames: () => OBSERVED,
    isToolAllowed,
    onToolsChanged: () => notifications.push('tools'),
    logger: { warn() {} },
  });
  const run = async (rawInput, agent) => {
    assert.ok(definition, 'command must be registered while active');
    return definition.handler({ rawInput, agent });
  };
  return {
    host, first, second, specialist, clock, notifications, controller, run,
    get definition() { return definition; },
    get childDisposers() { return childDisposers; },
    cleanup() {
      unregister();
      controller.dispose();
    },
  };
}

test('slash command helpers parse and resolve exact targets only', () => {
  assert.deepEqual(parseMcpCommandTokens(' /mcp tmdb, @影视  '), ['tmdb', '@影视']);
  assert.deepEqual(parseMcpCommandTokens('drop tmdb'), ['drop', 'tmdb']);
  assert.deepEqual(parseMcpCommandTokens(undefined), []);

  const records = [
    { key: 'conn_tmdb', serverName: 'tmdb' },
    { key: 'conn_film', serverName: 'film-studio' },
  ];
  const groups = [{ alias: '@影视', servers: ['tmdb', 'film-studio'] }];
  const direct = resolveMcpTargets(['tmdb', 'tmdb', '@影视'], groups, records);
  assert.deepEqual(direct.targets.map((r) => r.key), ['conn_tmdb', 'conn_film']);
  assert.deepEqual(direct.unknown, []);
  const typo = resolveMcpTargets(['tmdbx', '@影视x', '@不存在'], groups, records);
  assert.deepEqual(typo.targets, []);
  assert.deepEqual(typo.unknown, ['tmdbx', '@影视x', '@不存在']);

  const prefixes = [
    { key: 'a', serverName: 'alpha' },
    { key: 'b', serverName: 'alpha__beta' },
  ];
  const byKey = toolsByConnection(prefixes, [
    'mcp__alpha__one',
    'mcp__alpha__beta__two',
    'mcp__alpha__secret',
    'mcp__unrelated__x',
  ], (name) => name !== 'mcp__alpha__secret');
  assert.deepEqual(byKey.get('a'), ['mcp__alpha__one']);
  assert.deepEqual(byKey.get('b'), ['mcp__alpha__beta__two']);
});

test('registration, /mcp overview, and explicit session activation stay scoped', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());

  assert.equal(s.definition.name, 'mcp');
  assert.ok(s.definition.description.length > 0);
  assert.ok(s.definition.input.hint.length > 0);
  assert.equal(s.controller.status(s.first).activeCount, 0, 'registration must not activate tools');

  const overview = await s.run('', s.first);
  assert.equal(overview.kind, 'success');
  assert.match(overview.text, /领域组（6）/);
  assert.match(overview.text, /@影视/);
  assert.match(overview.text, /@科研/);
  assert.match(overview.text, /@编程/);
  assert.match(overview.text, /@爬虫/);
  assert.match(overview.text, /@媒体/);
  assert.match(overview.text, /@知识/);
  assert.match(overview.text, /@媒体（无可用；不可用：yt-dlp（已停用）、asset-browser（缺失））/);
  assert.match(overview.text, /tmdb（TMDB） \[会话·未开\]/);
  assert.match(overview.text, /biomcp（BioMCP） \[常驻\]/);
  const connectionSection = overview.text.split('连接（')[1] ?? '';
  assert.doesNotMatch(connectionSection, /yt-dlp/);
  assert.doesNotMatch(connectionSection, /pubmed/);
  assert.doesNotMatch(connectionSection, /special/);

  const activated = await s.run('tmdb', s.first);
  assert.equal(activated.kind, 'success');
  assert.match(activated.text, /tmdb（2 个工具）/);
  assert.equal(s.notifications.length, 1);
  const status = s.controller.status(s.first);
  assert.equal(status.activeCount, 2);
  assert.deepEqual(status.active.map((item) => item.publicName), ['mcp__tmdb__detail', 'mcp__tmdb__search']);
  assert.equal(status.active[0].expiresAt - status.active[0].activatedAt, 30 * 60_000);
  assert.equal(status.active[1].expiresAt - status.active[1].activatedAt, 30 * 60_000);

  const groupActivation = await s.run('@影视', s.first);
  assert.equal(groupActivation.kind, 'success');
  assert.match(groupActivation.text, /film-studio（1 个工具）/);
  assert.deepEqual(s.controller.status(s.first).active.map((item) => item.publicName), [
    'mcp__film-studio__list',
    'mcp__tmdb__detail',
    'mcp__tmdb__search',
  ]);

  const alwaysGroup = await s.run('@科研', s.first);
  assert.equal(alwaysGroup.kind, 'success');
  assert.match(alwaysGroup.text, /常驻跳过：biomcp/);
  assert.equal(s.controller.status(s.first).activeCount, 3);

  const emptyToolsGroup = await s.run('@爬虫', s.first);
  assert.equal(emptyToolsGroup.kind, 'error');
  assert.match(emptyToolsGroup.text, /没有可操作的目标连接/);
  assert.equal(s.controller.status(s.first).activeCount, 3);

  const beforeMedia = s.controller.status(s.first).revision;
  const mediaGroup = await s.run('@媒体', s.first);
  assert.equal(mediaGroup.kind, 'error');
  assert.match(mediaGroup.text, /没有可操作的目标连接/);
  assert.equal(s.controller.status(s.first).revision, beforeMedia);

  const notificationsBeforeUnknown = s.notifications.length;
  for (const raw of ['@不存在', 'tmdbx', 'pubmed', 'yt-dlp']) {
    const before = s.controller.status(s.first).revision;
    const res = await s.run(raw, s.first);
    assert.equal(res.kind, 'error', raw);
    assert.match(res.text, /未找到连接或领域组/);
    assert.equal(s.controller.status(s.first).revision, before, raw + ' must not mutate state');
  }
  assert.equal(s.notifications.length, notificationsBeforeUnknown);

  const revisionBeforeMixed = s.controller.status(s.second).revision;
  const mixed = await s.run('tmdb @不存在', s.second);
  assert.equal(mixed.kind, 'error');
  assert.match(mixed.text, /@不存在/);
  assert.equal(s.controller.status(s.second).revision, revisionBeforeMixed);
  assert.equal(s.controller.status(s.second).activeCount, 0);

  const scoped = await s.run('special', s.specialist);
  assert.equal(scoped.kind, 'success');
  assert.deepEqual(s.controller.status(s.specialist).active.map((item) => item.publicName), ['mcp__special__ping']);
  assert.equal(s.controller.status(s.first).activeCount, 3);
});

test('drop only revokes explicit targets and never affects sibling sessions', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());

  await s.run('tmdb', s.first);
  let result = await s.run('drop tmdb', s.second);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /没有需要撤销的激活：tmdb/);
  assert.equal(s.controller.status(s.first).activeCount, 2, 'second session drop must not touch first');
  assert.equal(s.controller.status(s.second).activeCount, 0);

  const secondOverview = await s.run('', s.second);
  assert.match(secondOverview.text, /tmdb（TMDB） \[会话·未开\]/);

  const beforeTypo = s.controller.status(s.first).revision;
  result = await s.run('drop tmdbx', s.first);
  assert.equal(result.kind, 'error');
  assert.match(result.text, /未找到连接或领域组：tmdbx/);
  assert.equal(s.controller.status(s.first).activeCount, 2);
  assert.equal(s.controller.status(s.first).revision, beforeTypo);

  result = await s.run('drop tmdb', s.first);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已撤销当前会话 MCP 激活：tmdb/);
  assert.match(result.text, /剩余 0 个激活工具/);
  assert.equal(s.controller.status(s.first).activeCount, 0);

  await s.run('@影视', s.first);
  assert.equal(s.controller.status(s.first).activeCount, 3);
  result = await s.run('drop @科研', s.first);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /没有需要撤销的激活：biomcp/);
  assert.equal(s.controller.status(s.first).activeCount, 3, 'always-on record is never revoked by drop');
  result = await s.run('drop @影视', s.first);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /film-studio/);
  assert.match(result.text, /剩余 0 个激活工具/);
  assert.equal(s.controller.status(s.first).activeCount, 0);

  result = await s.run('drop', s.first);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /当前会话没有已激活的 MCP 工具/);

  await s.run('tmdb film-studio', s.first);
  assert.equal(s.controller.status(s.first).activeCount, 3);
  result = await s.run('drop', s.first);
  assert.equal(result.kind, 'success');
  assert.match(result.text, /剩余 0 个工具/);
  assert.equal(s.controller.status(s.first).activeCount, 0);
});

test('30 minute authorization expires and controller rejects longer TTL', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());

  await s.run('tmdb', s.first);
  const active = s.controller.status(s.first);
  assert.equal(active.activeCount, 2);
  const expectedExpiry = s.clock.now + 30 * 60_000;
  for (const item of active.active) assert.equal(item.expiresAt, expectedExpiry);

  assert.throws(() => s.controller.activate(s.first, {
    connectionKey: 'conn_tmdb',
    publicNames: ['mcp__tmdb__search'],
    ttlMinutes: 31,
    expectedRevision: s.controller.status(s.first).revision,
    confirmed: true,
  }));
  const stillActive = s.controller.status(s.first);
  assert.equal(stillActive.activeCount, 2);
  assert.equal(stillActive.active[0].expiresAt, expectedExpiry);

  s.clock.now += 30 * 60_000 + 1;
  const expired = await s.run('', s.first);
  assert.match(expired.text, /当前会话 MCP 工具：已激活 0 个/);
  assert.match(expired.text, /tmdb（TMDB） \[会话·未开\]/);
});

test('disposer unregisters the command', () => {
  const s = setup();
  assert.ok(s.definition);
  s.cleanup();
  assert.equal(s.definition, null);
});
