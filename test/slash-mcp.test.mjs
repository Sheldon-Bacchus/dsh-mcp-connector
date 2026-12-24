import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCategoryGroups,
  buildSlashCatalogPayload,
  mergeDomainGroups,
  toolBelongsToConnection,
  registerSlashMcp,
} from '../lib/slash-mcp.js';

test('slash reports partial activation and both revocation forms without claiming full success', async () => {
  let command;
  let partial = true;
  const agent = {};
  const controller = {
    status: () => ({ revision: 1, activeCount: 1 }),
    activate: () => ({ partial }),
    deactivate: () => ({ changed: true, activeCount: 0, partial }),
  };
  const ctx = { inject: (_deps, cb) => cb({ effect: (fn) => fn(), commands: { register: (def) => { command = def; return () => {}; } } }) };
  const cleanup = registerSlashMcp(ctx, {
    sessionInjection: controller,
    getRecords: () => [{ key: 'x', serverName: 'demo', enabled: true, injectionMode: 'session' }],
    getDescriptors: () => [], readObservedNames: () => ['mcp__demo__tool'],
    logger: { warn() {} },
  });
  try {
    for (const input of ['demo', 'drop', 'drop demo']) {
      const result = await command.handler({ rawInput: input, agent });
      assert.equal(result.kind, 'error', input);
      assert.match(result.text, /schema 遮罩尚未同步/);
      if (input.startsWith('drop')) assert.match(result.text, /执行授权已撤销/);
      else {
        assert.match(result.text, /激活记录已更新/);
        assert.doesNotMatch(result.text, /已为当前会话激活/);
      }
    }
    controller.status = () => ({ revision: 2, activeCount: 1, partial: true });
    const listed = await command.handler({ rawInput: '', agent });
    assert.equal(listed.kind, 'error');
    assert.match(listed.text, /schema 遮罩尚未同步/);
    assert.match(listed.text, /状态未确认/);
    assert.doesNotMatch(listed.text, /已激活 1 个|会话·已开/);
    controller.status = () => ({ revision: 1, activeCount: 1 });
    partial = false;
    for (const input of ['demo', 'drop', 'drop demo']) {
      assert.equal((await command.handler({ rawInput: input, agent })).kind, 'success', input);
    }
    controller.status = () => ({ revision: 2, activeCount: 0, restrictionPending: true });
    const pending = await command.handler({ rawInput: 'drop', agent });
    assert.equal(pending.kind, 'error');
    assert.match(pending.text, /schema 遮罩尚未同步/);
  } finally { cleanup(); }
});

test('slash multi-target activation reports error when one target fails after another succeeds', async () => {
  let command;
  let calls = 0;
  const ctx = { inject: (_deps, cb) => cb({ effect: (fn) => fn(), commands: { register: (def) => { command = def; return () => {}; } } }) };
  const cleanup = registerSlashMcp(ctx, {
    sessionInjection: {
      status: () => ({ revision: calls, activeCount: calls }),
      activate: ({}, input) => { if (input.connectionKey === 'b') throw new Error('synthetic failure'); calls++; return {}; },
      deactivate: () => ({}),
    },
    getRecords: () => [
      { key: 'a', serverName: 'alpha', enabled: true, injectionMode: 'session' },
      { key: 'b', serverName: 'beta', enabled: true, injectionMode: 'session' },
    ],
    getDescriptors: () => [], readObservedNames: () => ['mcp__alpha__tool', 'mcp__beta__tool'],
    logger: { warn() {} },
  });
  try {
    const result = await command.handler({ rawInput: 'alpha beta', agent: {} });
    assert.equal(result.kind, 'error');
    assert.equal(calls, 1);
    assert.match(result.text, /alpha（1 个工具）/);
    assert.match(result.text, /beta（synthetic failure）/);
  } finally { cleanup(); }
});

test('uncertain session catalog hides activation and enablement without changing always mode', () => {
  const payload = buildSlashCatalogPayload({
    sessionId: 's',
    records: [
      { key: 'a', serverName: 'alpha', injectionMode: 'session' },
      { key: 'b', serverName: 'beta', injectionMode: 'always' },
    ],
    observedNames: ['mcp__alpha__one', 'mcp__alpha__two', 'mcp__beta__one'],
    activeByPublicName: new Map([['mcp__alpha__one', { expiresAt: 123 }]]),
    sessionStatusUncertain: true,
  });
  const session = payload.servers.find((item) => item.serverName === 'alpha');
  const always = payload.servers.find((item) => item.serverName === 'beta');
  assert.equal(session.activeToolCount, null);
  assert.deepEqual(session.tools.map((tool) => tool.status), ['unavailable', 'unavailable']);
  assert.equal(always.activeToolCount, 1);
  assert.equal(always.tools[0].status, 'available');
});

test('slash list marks uncertain session group members unavailable but retains always members', async () => {
  let command;
  let status = {};
  const ctx = { inject: (_deps, cb) => cb({ effect: (fn) => fn(), commands: { register: (def) => { command = def; return () => {}; } } }) };
  const cleanup = registerSlashMcp(ctx, {
    sessionInjection: { status: () => status, activate: () => ({}), deactivate: () => ({}) },
    getRecords: () => [
      { key: 'p', serverName: 'pubmed', enabled: true, injectionMode: 'session' },
      { key: 'r', serverName: 'rcsb', enabled: true, injectionMode: 'always' },
    ],
    getDescriptors: () => [], readObservedNames: () => ['mcp__pubmed__search', 'mcp__rcsb__search'],
    logger: { warn() {} },
  });
  try {
    for (const key of ['partial', 'restrictionPending', 'statusUnavailable']) {
      status = { [key]: true };
      const result = await command.handler({ rawInput: '', agent: {} });
      assert.equal(result.kind, 'error', key);
      assert.match(result.text, /@科研（rcsb；不可用：pubmed（不可用）/);
      assert.doesNotMatch(result.text, /@科研（pubmed/);
      if (key === 'statusUnavailable') {
        assert.match(result.text, /无法确认会话工具 schema 遮罩是否同步/);
        assert.doesNotMatch(result.text, /遮罩尚未同步/);
      } else assert.match(result.text, /遮罩尚未同步/);
    }
    status = {};
    const recovered = await command.handler({ rawInput: '', agent: {} });
    assert.equal(recovered.kind, 'success');
    assert.match(recovered.text, /@科研（pubmed、rcsb/);
  } finally { cleanup(); }
});

test('领域组覆盖当前连接，并仅在旧服务可见时兼容旧服务', () => {
  const names = ['tmdb', 'framethrower', 'story-miner', 'h3-art', 'pubmed', 'rcsb', 'biomcp', 'repomix', 'gitnexus', 're-toolkit', 'ghidra-mcp', 'scrapling', 'yt-dlp', 'asset-browser', 'qmd', 'wiki-local', 'pageindex-local'];
  const records = names.map((serverName) => ({ serverName, enabled: true }));
  const groups = Object.fromEntries(mergeDomainGroups(records).map((group) => [group.alias, group]));
  assert.deepEqual(groups['@影视'].servers, ['tmdb', 'framethrower', 'story-miner', 'h3-art']);
  assert.deepEqual(groups['@科研'].servers, ['pubmed', 'rcsb', 'biomcp']);
  assert.deepEqual(groups['@编程'].servers, ['repomix', 'gitnexus', 're-toolkit', 'ghidra-mcp']);
  assert.deepEqual(groups['@爬虫'].servers, ['scrapling']);
  assert.deepEqual(groups['@媒体'].servers, ['yt-dlp', 'asset-browser']);
  assert.deepEqual(groups['@知识'].servers, ['qmd', 'wiki-local', 'pageindex-local']);
  assert.equal(groups['@影视'].unavailableMembers.length, 0);
  const legacy = mergeDomainGroups([...records, { serverName: 'film-studio', enabled: true }]);
  assert.ok(legacy.find((group) => group.alias === '@影视').servers.includes('film-studio'));
});

test('buildCategoryGroups groups only enabled connections by catalog category', () => {
  const groups = buildCategoryGroups([
    { key: 'a', serverName: 'alpha', connectorId: 'c1', enabled: true },
    { key: 'b', serverName: 'beta', connectorId: 'c2', enabled: false },
    { key: 'c', serverName: 'gamma', connectorId: 'c3', enabled: true },
  ], [
    { id: 'c1', category: '科研' },
    { id: 'c2', category: '科研' },
    { id: 'c3', category: '效率工具' },
  ]);
  assert.deepEqual(groups, [
    { alias: '@科研', label: '科研', servers: ['alpha'] },
    { alias: '@效率工具', label: '效率工具', servers: ['gamma'] },
  ]);
});

test('toolBelongsToConnection accepts only exact server-prefixed public names', () => {
  const record = { key: 'k', serverName: 'tmdb' };
  assert.equal(toolBelongsToConnection(record, 'mcp__tmdb__search'), true);
  assert.equal(toolBelongsToConnection(record, 'mcp__tmdb__'), false);
  assert.equal(toolBelongsToConnection(record, 'mcp__tmdbx__search'), false);
  assert.equal(toolBelongsToConnection(record, 'mcp__other__search'), false);
  assert.equal(toolBelongsToConnection(record, 'mcp__tmdb__search/extra'), true);
  assert.equal(toolBelongsToConnection(record, ''), false);
  assert.equal(toolBelongsToConnection(record, null), false);
  assert.equal(toolBelongsToConnection({ key: 'k', serverName: '' }, 'mcp____x'), false);
  assert.equal(toolBelongsToConnection(null, 'mcp__tmdb__search'), false);
});

test('mergeDomainGroups and buildSlashCatalogPayload sanitize credentials and expose single-tool session states', () => {
  const records = [
    {
      key: 'conn_tmdb',
      name: 'TMDB',
      serverName: 'tmdb',
      connectorId: '__json__',
      transport: 'stdio',
      command: 'python',
      args: ['secret.py'],
      env: { API_KEY: 'top-secret' },
      enabled: true,
      injectionMode: 'session',
    },
    {
      key: 'conn_bio',
      name: 'BioMCP',
      serverName: 'biomcp',
      connectorId: 'bio-id',
      enabled: true,
      injectionMode: 'always',
    },
  ];
  const groups = mergeDomainGroups(records, [{ id: 'bio-id', category: '科研' }]);
  assert.deepEqual(groups.map((g) => g.alias), ['@影视', '@科研', '@编程', '@爬虫', '@媒体', '@知识']);

  const payload = buildSlashCatalogPayload({
    sessionId: 'sess_1',
    workspaceId: 'ws_1',
    records,
    descriptors: [{ id: 'bio-id', category: '科研' }],
    observedNames: ['mcp__tmdb__search', 'mcp__tmdb__detail', 'mcp__biomcp__get'],
    cachedToolsByKey: new Map([['conn_tmdb', [{ name: 'search', description: '搜索电影' }]]]),
    activeByPublicName: new Map([['mcp__tmdb__search', { publicName: 'mcp__tmdb__search', expiresAt: 123_456 }]]),
    scopeBindingForKey: (key) => key === 'conn_tmdb'
      ? { connectionKey: key, global: false, projects: ['ws_1'] }
      : { connectionKey: key, global: true, projects: [] },
    workspaceNames: new Map([['ws_1', '漫剧']]),
    isToolAllowed: (name) => name !== 'mcp__tmdb__detail',
  });

  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, 'sess_1');
  assert.equal(payload.workspaceId, 'ws_1');
  assert.equal(payload.supportsToolAlways, false);
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('top-secret'), false);
  assert.equal(serialized.includes('secret.py'), false);
  assert.equal(payload.servers[0].activeToolCount, 1);
  assert.equal(payload.servers[0].totalToolCount, 1);
  assert.deepEqual(payload.servers[0].tools, [
    { publicName: 'mcp__tmdb__search', toolName: 'search', description: '搜索电影', status: 'session_ttl' },
  ]);
  assert.deepEqual(payload.servers[0].domainGroups, ['@影视']);
  assert.equal(payload.servers[0].scope.global, false);
  assert.deepEqual(payload.servers[0].scope.projects, ['ws_1']);
  assert.equal(payload.servers[1].tools[0].status, 'available');
});

test('slash catalog payload is session-scoped: sibling tool stays enableable when only one tool is granted', () => {
  const records = [
    { key: 'conn_tmdb', name: 'TMDB', serverName: 'tmdb', enabled: true, injectionMode: 'session' },
  ];
  const base = {
    records,
    observedNames: ['mcp__tmdb__search', 'mcp__tmdb__detail'],
  };
  const payloadFor = (sessionId, activeByPublicName) => buildSlashCatalogPayload({
    ...base,
    sessionId,
    workspaceId: 'ws_1',
    activeByPublicName,
  });

  const sessionA = payloadFor('sess_A', new Map([
    ['mcp__tmdb__search', { publicName: 'mcp__tmdb__search', expiresAt: 999_999 }],
  ]));
  const sessionB = payloadFor('sess_B', new Map());

  const statusOf = (payload, publicName) => payload.servers[0].tools.find((tool) => tool.publicName === publicName)?.status;
  assert.equal(statusOf(sessionA, 'mcp__tmdb__search'), 'session_ttl');
  assert.equal(statusOf(sessionA, 'mcp__tmdb__detail'), 'enableable');
  assert.equal(sessionA.servers[0].activeToolCount, 1);
  assert.equal(sessionA.servers[0].totalToolCount, 2);
  assert.equal(statusOf(sessionB, 'mcp__tmdb__search'), 'enableable');
  assert.equal(statusOf(sessionB, 'mcp__tmdb__detail'), 'enableable');
  assert.equal(sessionB.servers[0].activeToolCount, 0);
  assert.equal(sessionA.sessionId, 'sess_A');
  assert.equal(sessionB.sessionId, 'sess_B');
});

test('mergeDomainGroups exposes canonical members and disabled/missing/unavailable reasons', () => {
  const records = [
    { key: 'a', serverName: 'tmdb', connectorId: 'c1', enabled: true },
    { key: 'b', serverName: 'biomcp', connectorId: 'c2', enabled: true },
    { key: 'c', serverName: 'scrapling', connectorId: 'c3', enabled: true },
    { key: 'd', serverName: 'yt-dlp', connectorId: 'c4', enabled: false },
    { key: 'e', serverName: 'custom', connectorId: 'c5', enabled: true },
  ];
  const descriptors = [{ id: 'c5', category: '自定义' }];
  const groups = mergeDomainGroups(records, descriptors, undefined, { isOperable: (r) => r.serverName !== 'custom' });
  const byAlias = Object.fromEntries(groups.map((g) => [g.alias, g]));
  assert.deepEqual(Object.keys(byAlias), ['@影视', '@科研', '@编程', '@爬虫', '@媒体', '@知识', '@自定义']);
  assert.deepEqual(byAlias['@影视'].servers, ['tmdb']);
  assert.deepEqual(byAlias['@影视'].unavailableMembers, [
    { serverName: 'framethrower', reason: 'missing' },
    { serverName: 'story-miner', reason: 'missing' },
    { serverName: 'h3-art', reason: 'missing' },
  ]);
  assert.deepEqual(byAlias['@科研'].servers, ['biomcp']);
  assert.deepEqual(byAlias['@科研'].unavailableMembers, [
    { serverName: 'pubmed', reason: 'missing' },
    { serverName: 'rcsb', reason: 'missing' },
  ]);
  assert.deepEqual(byAlias['@编程'], {
    alias: '@编程',
    label: '代码与逆向',
    servers: [],
    unavailableMembers: [
      { serverName: 'repomix', reason: 'missing' },
      { serverName: 'gitnexus', reason: 'missing' },
      { serverName: 're-toolkit', reason: 'missing' },
      { serverName: 'ghidra-mcp', reason: 'missing' },
    ],
  });
  assert.deepEqual(byAlias['@爬虫'].servers, ['scrapling']);
  assert.deepEqual(byAlias['@爬虫'].unavailableMembers, []);
  assert.deepEqual(byAlias['@媒体'].unavailableMembers, [
    { serverName: 'yt-dlp', reason: 'disabled' },
    { serverName: 'asset-browser', reason: 'missing' },
  ]);
  assert.deepEqual(byAlias['@自定义'], {
    alias: '@自定义',
    label: '自定义',
    servers: [],
    unavailableMembers: [{ serverName: 'custom', reason: 'unavailable' }],
  });

  const disabledLeftOut = mergeDomainGroups(records, descriptors, undefined, { isOperable: () => true });
  const disabledByAlias = Object.fromEntries(disabledLeftOut.map((g) => [g.alias, g]));
  assert.deepEqual(disabledByAlias['@自定义'].servers, ['custom']);
  assert.deepEqual(disabledByAlias['@媒体'].unavailableMembers.find((m) => m.serverName === 'yt-dlp'), {
    serverName: 'yt-dlp', reason: 'disabled',
  });
});

test('buildSlashCatalogPayload follows the disabled/unavailable contract and keeps hidden records private', () => {
  const records = [
    { key: 'conn_tmdb', name: 'TMDB', serverName: 'tmdb', connectorId: 'c1', enabled: true, injectionMode: 'session' },
    { key: 'conn_bio', name: 'BioMCP', serverName: 'biomcp', connectorId: 'c2', enabled: true, injectionMode: 'always' },
    { key: 'conn_crawl', name: 'Crawl4AI', serverName: 'crawl4ai', connectorId: 'c3', enabled: true, injectionMode: 'session' },
    { key: 'conn_yt', name: 'yt-dlp', serverName: 'yt-dlp', connectorId: 'c4', enabled: false, injectionMode: 'session' },
    { key: 'conn_hidden', name: 'Hidden', serverName: 'special', connectorId: 'c5', enabled: true, injectionMode: 'session', url: 'https://secret.example' },
    { key: 'conn_hidden_secret', name: 'Secret', serverName: 'secretflow', connectorId: 'c6', enabled: true, injectionMode: 'always' },
  ];
  const descriptors = [
    { id: 'c1', category: '效率工具' },
    { id: 'c3', category: '爬虫' },
    { id: 'c4', category: '媒体' },
    { id: 'c5', category: '私有分类' },
    { id: 'c6', category: '秘密分类' },
  ];
  const base = {
    sessionId: 'sess_1',
    workspaceId: 'ws_1',
    records,
    descriptors,
    isRecordVisible: (record) => record.serverName !== 'special' && record.serverName !== 'secretflow',
    observedNames: [
      'mcp__tmdb__search',
      'mcp__tmdb__detail',
      'mcp__biomcp__get',
      'mcp__special__ping',
      'mcp__secretflow__leak',
    ],
    cachedToolsByKey: new Map([
      ['conn_tmdb', [
        { name: 'search', description: 'search' },
        { name: 'cachedonly', description: 'cached only' },
        { name: 'denied', description: 'denied' },
      ]],
      ['conn_bio', [{ name: 'get', description: 'get' }, { name: 'ghost', description: 'ghost' }]],
    ]),
    activeByPublicName: new Map([
      ['mcp__tmdb__search', { publicName: 'mcp__tmdb__search', expiresAt: 123_456 }],
      ['mcp__tmdb__cachedonly', { publicName: 'mcp__tmdb__cachedonly', expiresAt: null }],
      ['mcp__biomcp__ghost', { publicName: 'mcp__biomcp__ghost', expiresAt: 999 }],
    ]),
    scopeBindingForKey: (key) => ({ connectionKey: key, global: true, projects: [] }),
    isToolAllowed: (name) => !name.endsWith('__denied'),
    connectionStateForKey: (record) => record.serverName === 'tmdb' ? ' healthy ' : record.serverName === 'biomcp' ? '' : 'unknown',
  };
  const payload = buildSlashCatalogPayload(base);

  assert.deepEqual(payload.servers.map((server) => server.serverName), ['tmdb', 'biomcp', 'crawl4ai']);
  assert.deepEqual(payload.disabledServers, [{ serverName: 'yt-dlp', name: 'yt-dlp' }]);
  const serialized = JSON.stringify(payload);
  for (const hidden of ['special', 'secretflow', '私有分类', '秘密分类', 'secret.example']) {
    assert.equal(serialized.includes(hidden), false, hidden + ' must stay hidden');
  }

  const tmdb = payload.servers[0];
  assert.equal(tmdb.connectionState, 'healthy');
  assert.equal(tmdb.sessionInjectionIssue, '');
  assert.equal(tmdb.activeToolCount, 1);
  assert.equal(tmdb.totalToolCount, 3);
  assert.deepEqual(tmdb.tools.map((tool) => [tool.toolName, tool.status]), [
    ['cachedonly', 'unavailable'],
    ['detail', 'enableable'],
    ['search', 'session_ttl'],
  ]);
  assert.deepEqual(tmdb.domainGroups, ['@影视', '@效率工具']);

  const bio = payload.servers[1];
  assert.equal(bio.connectionState, 'unknown');
  assert.equal(bio.sessionInjectionIssue, '');
  assert.equal(bio.activeToolCount, 1);
  assert.deepEqual(bio.tools.map((tool) => [tool.toolName, tool.status]), [
    ['get', 'available'],
    ['ghost', 'unavailable'],
  ]);

  const crawler = payload.servers[2];
  assert.equal(crawler.connectionState, 'unknown');
  assert.deepEqual(crawler.tools, []);
  assert.equal(crawler.activeToolCount, 0);

  const groupByAlias = Object.fromEntries(payload.groups.map((group) => [group.alias, group]));
  assert.deepEqual(groupByAlias['@影视'].servers, ['tmdb']);
  assert.deepEqual(groupByAlias['@影视'].unavailableMembers, [
    { serverName: 'framethrower', reason: 'missing' },
    { serverName: 'story-miner', reason: 'missing' },
    { serverName: 'h3-art', reason: 'missing' },
  ]);
  assert.deepEqual(groupByAlias['@爬虫'].servers, []);
  assert.deepEqual(groupByAlias['@爬虫'].unavailableMembers, [
    { serverName: 'scrapling', reason: 'missing' },
    { serverName: 'crawl4ai', reason: 'unavailable' },
  ]);
  assert.deepEqual(groupByAlias['@媒体'].unavailableMembers, [
    { serverName: 'yt-dlp', reason: 'disabled' },
    { serverName: 'asset-browser', reason: 'missing' },
  ]);
  assert.deepEqual(groupByAlias['@效率工具'].servers, ['tmdb']);
  assert.equal(groupByAlias['@编程'].servers.length, 0);
  assert.equal(payload.groups.some((group) => group.alias === '@私有分类' || group.alias === '@秘密分类'), false);

  const issue = '  Host 缺少 tools.guard()  ';
  const degraded = buildSlashCatalogPayload({ ...base, sessionInjectionIssue: issue });
  const tmdbDegraded = degraded.servers[0];
  const bioDegraded = degraded.servers[1];
  assert.equal(tmdbDegraded.sessionInjectionIssue, 'Host 缺少 tools.guard()');
  assert.equal(tmdbDegraded.tools.every((tool) => tool.status === 'unavailable'), true);
  assert.equal(tmdbDegraded.activeToolCount, 0);
  assert.equal(bioDegraded.sessionInjectionIssue, '');
  assert.deepEqual(bioDegraded.tools.map((tool) => tool.status), ['available', 'unavailable']);
  assert.equal(bioDegraded.activeToolCount, 1);
});

test('buildSlashCatalogPayload normalizes explicit domainGroups and throws away unusable members', () => {
  const payload = buildSlashCatalogPayload({
    sessionId: 'sess_2',
    records: [{ key: 'k', name: 'TMDB', serverName: 'tmdb', enabled: true, injectionMode: 'session' }],
    domainGroups: [{
      alias: '@测试',
      label: '测试组',
      servers: ['tmdb'],
      unavailableMembers: [
        { serverName: 'alpha', reason: 'disabled' },
        { serverName: 'beta', reason: 'missing' },
        { serverName: 'gamma', reason: 'unknown-reason' },
        { serverName: '', reason: 'missing' },
        null,
      ],
    }],
  });
  assert.deepEqual(payload.groups, [{
    alias: '@测试',
    label: '测试组',
    servers: ['tmdb'],
    unavailableMembers: [
      { serverName: 'alpha', reason: 'disabled' },
      { serverName: 'beta', reason: 'missing' },
      { serverName: 'gamma', reason: 'unavailable' },
    ],
  }]);
  assert.equal(payload.disabledServers.length, 0);
});
