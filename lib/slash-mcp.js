/**
 * Sanitized `/mcp-connector/slash-catalog` payload builder and helpers for the
 * `/mcp-connector/slash-catalog`, `/mcp-connector/session-tool-grant` and
 * `/mcp-connector/session-tool-revoke` routes.
 * The payload is strictly sanitized: no credentials, commands or paths.
 */
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { scopeLabel } from './connection-scopes.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';

const tZh = createTranslator(DEFAULT_LOCALE);

/** 内置本地领域一键组（用于无市场分类的 JSON/手动连接）。 */
export function defaultDomainGroups(t = tZh) {
  return [
    { alias: t('@影视'), label: t('影视创作'), servers: ['tmdb', 'framethrower', 'story-miner', 'h3-art'] },
    { alias: t('@科研'), label: t('学术科研'), servers: ['pubmed', 'rcsb', 'biomcp'] },
    { alias: t('@编程'), label: t('代码与逆向'), servers: ['repomix', 'gitnexus', 're-toolkit', 'ghidra-mcp'] },
    { alias: t('@爬虫'), label: t('网页抓取'), servers: ['scrapling'] },
    { alias: t('@媒体'), label: t('订阅与音视频'), servers: ['yt-dlp', 'asset-browser'] },
    { alias: t('@知识'), label: t('知识检索'), servers: ['qmd', 'wiki-local', 'pageindex-local'] },
  ];
}

export const DEFAULT_DOMAIN_GROUPS = Object.freeze(defaultDomainGroups(tZh));

export function buildCategoryGroups(records, descriptors = [], { includeDisabled = false } = {}) {
  const byConnectorId = new Map(
    (Array.isArray(descriptors) ? descriptors : [])
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => [item.id, item]),
  );
  const byAlias = new Map();
  for (const record of records) {
    if (!record || (record.enabled === false && !includeDisabled)) continue;
    const descriptor = byConnectorId.get(record.connectorId);
    const category = String(descriptor?.category ?? '').trim();
    if (!category) continue;
    const alias = category.startsWith('@') ? category : `@${category}`;
    if (!byAlias.has(alias)) byAlias.set(alias, { alias, label: category, servers: [] });
    const entry = byAlias.get(alias);
    if (!entry.servers.includes(record.serverName)) entry.servers.push(record.serverName);
  }
  return [...byAlias.values()];
}

/**
 * 合并目录分类与内置 `@领域` 分组。records 为当前工作区可见连接（可含已停用）。
 * `servers` 仅含已启用且可操作的成员；`unavailableMembers` 以 disabled/missing/unavailable
 * 标注不可用成员（不泄露工作区不可见连接与私有配置）。
 */
export function mergeDomainGroups(records, descriptors = [], defaults = DEFAULT_DOMAIN_GROUPS, { t: translate, isOperable } = {}) {
  const t = translate ?? tZh;
  const baseDefaults = translate ? defaultDomainGroups(translate) : defaults;
  const list = (Array.isArray(records) ? records : [])
    .filter((record) => record && typeof record.serverName === 'string' && record.serverName);
  const recordByServerName = new Map();
  for (const record of list) {
    if (!recordByServerName.has(record.serverName)) recordByServerName.set(record.serverName, record);
  }
  const byAlias = new Map();
  const pushGroup = (alias, label, memberNames) => {
    const cleanAlias = String(alias ?? '').trim();
    if (!cleanAlias) return;
    let entry = byAlias.get(cleanAlias.toLowerCase());
    if (!entry) {
      entry = {
        alias: cleanAlias,
        label: String(label ?? '').trim() || cleanAlias.replace(/^@/, ''),
        servers: [],
        unavailableMembers: [],
      };
      byAlias.set(cleanAlias.toLowerCase(), entry);
    }
    const seen = new Set([
      ...entry.servers,
      ...entry.unavailableMembers.map((item) => item.serverName),
    ]);
    for (const rawName of memberNames ?? []) {
      const serverName = typeof rawName === 'string' ? rawName.trim() : '';
      if (!serverName || seen.has(serverName)) continue;
      seen.add(serverName);
      const record = recordByServerName.get(serverName);
      if (!record) {
        entry.unavailableMembers.push({ serverName, reason: 'missing' });
      } else if (record.enabled === false) {
        entry.unavailableMembers.push({ serverName, reason: 'disabled' });
      } else if (typeof isOperable === 'function' && !isOperable(record)) {
        entry.unavailableMembers.push({ serverName, reason: 'unavailable' });
      } else {
        entry.servers.push(serverName);
      }
    }
  };
  for (const group of baseDefaults ?? []) {
    pushGroup(group.alias, group.label, group.servers);
  }
  // 旧服务仅在当前项目确有连接时加入，避免把未配置的旧条目当成必选成员。
  for (const group of [
    { alias: t('@影视'), label: t('影视创作'), servers: ['film-studio', 'dramaclaw'] },
    { alias: t('@爬虫'), label: t('网页抓取'), servers: ['crawl4ai'] },
    { alias: t('@媒体'), label: t('订阅与音视频'), servers: ['rsshub'] },
  ]) {
    const visible = group.servers.filter((name) => recordByServerName.has(name));
    if (visible.length) pushGroup(group.alias, group.label, visible);
  }
  for (const group of buildCategoryGroups(list, descriptors, { includeDisabled: true })) {
    pushGroup(group.alias, group.label, group.servers);
  }
  return [...byAlias.values()].filter((group) => group.servers.length > 0 || group.unavailableMembers.length > 0);
}

/** Whether a public tool name (`mcp__<server>__<tool>`) belongs to the given connection record. */
export function toolBelongsToConnection(record, publicName) {
  if (!record || typeof publicName !== 'string') return false;
  const serverName = String(record.serverName ?? '').trim();
  if (!serverName) return false;
  const prefix = `mcp__${serverName}__`;
  return publicName.startsWith(prefix) && publicName.length > prefix.length;
}

/** 生成严格脱敏的 `/mcp-connector/slash-catalog` 响应体（0 凭据/命令/路径）。 */
export function buildSlashCatalogPayload({
  sessionId,
  workspaceId = null,
  records = [],
  isRecordVisible = () => true,
  descriptors = [],
  observedNames = [],
  cachedToolsByKey = new Map(),
  activeByPublicName = new Map(),
  scopeBindingForKey = (key) => ({ connectionKey: key, global: true, projects: [] }),
  workspaceNames = new Map(),
  isToolAllowed = () => true,
  connectionStateForKey = () => 'unknown',
  sessionInjectionIssue = '',
  sessionStatusUncertain = false,
  domainGroups,
  t = tZh,
} = {}) {
  const allRecords = (Array.isArray(records) ? records : []).filter((record) => (
    record
    && typeof record.key === 'string' && record.key
    && typeof record.serverName === 'string' && record.serverName
    && (typeof isRecordVisible !== 'function' || isRecordVisible(record) !== false)
  ));
  const visibleRecords = allRecords.filter((record) => record.enabled !== false);
  const disabledRecords = allRecords.filter((record) => record.enabled === false);
  const observedList = (Array.isArray(observedNames) ? observedNames : [])
    .filter((name) => typeof name === 'string' && name);
  const injectionIssue = typeof sessionInjectionIssue === 'string' ? sessionInjectionIssue.trim() : '';
  const stateOf = (record) => {
    try {
      const raw = connectionStateForKey(record);
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
    } catch {}
    return 'unknown';
  };
  const analyses = new Map();
  const operableRecords = new Set();

  for (const record of visibleRecords) {
    const mode = normalizeInjectionMode(record.injectionMode, { t });
    const binding = scopeBindingForKey(record.key) ?? { connectionKey: record.key, global: true, projects: [] };
    const cachedTools = Array.isArray(cachedToolsByKey.get?.(record.key)) ? cachedToolsByKey.get(record.key) : [];
    const descByToolName = new Map();
    const knownToolNames = new Set();

    for (const cached of cachedTools) {
      const toolName = String(cached?.name ?? '').trim();
      if (!toolName) continue;
      knownToolNames.add(toolName);
      if (typeof cached?.description === 'string' && cached.description) {
        descByToolName.set(toolName, cached.description);
      }
    }

    const prefix = `mcp__${record.serverName}__`;
    const observedToolNames = new Set();
    for (const publicName of observedList) {
      if (typeof publicName !== 'string' || !publicName.startsWith(prefix)) continue;
      const toolName = publicName.slice(prefix.length);
      if (toolName) {
        knownToolNames.add(toolName);
        observedToolNames.add(toolName);
      }
    }

    const serverIssue = mode === 'session' ? injectionIssue : '';
    const tools = [...knownToolNames]
      .sort()
      .map((toolName) => {
        const publicName = `${prefix}${toolName}`;
        if (!isToolAllowed(publicName, record)) return null;
        const observed = observedToolNames.has(toolName);
        const activeEntry = activeByPublicName.get?.(publicName);
        let status;
        if (mode === 'always') {
          status = observed ? 'available' : 'unavailable';
        } else if (!observed || serverIssue || sessionStatusUncertain) {
          status = 'unavailable';
        } else if (activeEntry) {
          status = activeEntry.expiresAt == null ? 'session_active' : 'session_ttl';
        } else {
          status = 'enableable';
        }
        return {
          publicName,
          toolName,
          description: descByToolName.get(toolName) ?? '',
          status,
        };
      })
      .filter(Boolean);

    const operable = tools.some((tool) => (
      tool.status === 'available'
      || tool.status === 'session_active'
      || tool.status === 'session_ttl'
      || tool.status === 'enableable'
    ));
    if (operable) operableRecords.add(record);
    analyses.set(record, { mode, binding, serverIssue, tools });
  }

  let groups;
  if (Array.isArray(domainGroups)) {
    groups = domainGroups
      .filter((group) => group && typeof group.alias === 'string')
      .map((group) => ({
        ...group,
        servers: Array.isArray(group.servers) ? [...group.servers] : [],
        unavailableMembers: Array.isArray(group.unavailableMembers)
          ? group.unavailableMembers
            .filter((member) => member && typeof member.serverName === 'string' && member.serverName)
            .map((member) => ({
              serverName: member.serverName,
              reason: member.reason === 'disabled' || member.reason === 'missing' ? member.reason : 'unavailable',
            }))
          : [],
      }));
  } else {
    groups = mergeDomainGroups(allRecords, descriptors, DEFAULT_DOMAIN_GROUPS, {
      t,
      isOperable: (record) => operableRecords.has(record),
    });
  }

  const servers = visibleRecords.map((record) => {
    const analysis = analyses.get(record);
    const { mode, binding, serverIssue, tools } = analysis;
    const activeToolCount = mode === 'session' && sessionStatusUncertain ? null : tools.filter((tool) => (
      tool.status === 'available' || tool.status === 'session_active' || tool.status === 'session_ttl'
    )).length;
    const serverGroups = groups.filter((group) => group.servers.includes(record.serverName)).map((group) => group.alias);

    return {
      connectionKey: record.key,
      serverName: record.serverName,
      name: record.name ?? record.serverName,
      enabled: record.enabled !== false,
      injectionMode: mode,
      connectionState: stateOf(record),
      sessionInjectionIssue: serverIssue,
      scope: {
        global: binding.global === true,
        projects: Array.isArray(binding.projects) ? [...binding.projects] : [],
        label: scopeLabel(binding, workspaceNames, { t }),
      },
      domainGroups: serverGroups,
      activeToolCount,
      totalToolCount: tools.length,
      tools,
    };
  });

  const disabledServers = [];
  const seenDisabled = new Set();
  for (const record of disabledRecords) {
    if (seenDisabled.has(record.serverName)) continue;
    seenDisabled.add(record.serverName);
    disabledServers.push({ serverName: record.serverName, name: record.name ?? record.serverName });
  }

  return {
    ok: true,
    sessionId,
    workspaceId: workspaceId ?? null,
    supportsToolAlways: false,
    groups,
    servers,
    disabledServers,
  };
}

/** 解析 /mcp 原始参数为空白/逗号分隔的 token；可选剥离一次显式 /mcp 前缀。 */
export function parseMcpCommandTokens(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/[\s,，]+/).filter(Boolean);
  if (tokens[0] === '/mcp') tokens.shift();
  return tokens;
}

/**
 * 将显式 token 精确解析为当前可见连接：服务名必须完全相等，@组名必须命中
 * 当前非空领域组；未知 token 单独返回，绝不猜测或扩大目标集合。
 */
export function resolveMcpTargets(tokens, groups, records) {
  const recordByServerName = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (record && typeof record.serverName === 'string' && record.serverName && !recordByServerName.has(record.serverName)) {
      recordByServerName.set(record.serverName, record);
    }
  }
  const groupByAlias = new Map(
    (Array.isArray(groups) ? groups : [])
      .filter((group) => group && typeof group.alias === 'string')
      .map((group) => [group.alias.toLowerCase(), group]),
  );
  const targets = [];
  const seenKeys = new Set();
  const unknown = [];
  const pushTarget = (record) => {
    if (!record || seenKeys.has(record.key)) return;
    seenKeys.add(record.key);
    targets.push(record);
  };
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    if (token.startsWith('@')) {
      const group = groupByAlias.get(token.toLowerCase());
      if (!group) {
        unknown.push(token);
        continue;
      }
      for (const serverName of group.servers ?? []) {
        const record = recordByServerName.get(serverName);
        if (record) pushTarget(record);
      }
      continue;
    }
    const record = recordByServerName.get(token);
    if (record) pushTarget(record);
    else unknown.push(token);
  }
  return { targets, unknown };
}

/** 按服务名前缀最长归属观测到的 public 工具名；只保留归属明确且被治理允许的工具。 */
export function toolsByConnection(records, observedNames, isToolAllowed = () => true) {
  const list = Array.isArray(records) ? records.filter((record) => record && record.key && record.serverName) : [];
  const byKey = new Map(list.map((record) => [record.key, []]));
  const longestFirst = [...list].sort((left, right) => right.serverName.length - left.serverName.length);
  for (const publicName of Array.isArray(observedNames) ? observedNames : []) {
    if (typeof publicName !== 'string' || !publicName.startsWith('mcp__')) continue;
    const record = longestFirst.find((candidate) => toolBelongsToConnection(candidate, publicName));
    if (!record || !isToolAllowed(publicName, record)) continue;
    const names = byKey.get(record.key);
    if (names && !names.includes(publicName)) names.push(publicName);
  }
  for (const names of byKey.values()) names.sort();
  return byKey;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 注册宿主 /mcp 命令：仅通过 sessionInjection 的 status/activate/deactivate
 * 操作当前 Agent，复用其 Workspace 可见性、Governance deny 与 Host guard 守卫。
 * 查询/未知参数/空组不激活；drop 只撤销明确目标；显式命令即用户确认，TTL 上限 30 分钟。
 */
export function registerSlashMcp(ctx, deps = {}) {
  const t = deps.t ?? tZh;
  const { sessionInjection, logger } = deps;
  if (!sessionInjection
      || typeof sessionInjection.status !== 'function'
      || typeof sessionInjection.activate !== 'function'
      || typeof sessionInjection.deactivate !== 'function') {
    logger?.warn?.(t('mcp-connector /mcp 命令未挂载: 缺少会话注入控制器'));
    return () => {};
  }
  if (typeof ctx?.inject !== 'function') {
    logger?.warn?.(t('mcp-connector /mcp 命令未挂载: 当前 Host 不支持 commands 注入'));
    return () => {};
  }

  const isToolAllowed = typeof deps.isToolAllowed === 'function' ? deps.isToolAllowed : () => true;
  const visibleRecords = (agent) => [...(deps.getRecords?.() ?? [])]
    .filter((record) => record
      && typeof record.key === 'string' && record.key
      && typeof record.serverName === 'string' && record.serverName
      && deps.isRecordVisible?.(record, agent) !== false);
  const accessibleRecords = (visible) => visible.filter((record) => record.enabled !== false);
  const capabilityIssue = () => {
    try {
      const { unavailableReason } = sessionInjection.capabilities?.() ?? {};
      return typeof unavailableReason === 'string' ? unavailableReason.trim() : '';
    } catch {
      return '';
    }
  };
  const operableServerNames = (records, observed, sessionStatusUncertain = false) => {
    const allowedByKey = toolsByConnection(records, observed, isToolAllowed);
    const issue = capabilityIssue();
    const names = new Set();
    for (const record of records) {
      if ((allowedByKey.get(record.key) ?? []).length === 0) continue;
      let mode;
      try {
        mode = normalizeInjectionMode(record.injectionMode, { t });
      } catch {
        continue;
      }
      if (mode === 'session' && (issue || sessionStatusUncertain)) continue;
      names.add(record.serverName);
    }
    return names;
  };
  const groupsFor = (visible, operableNames) => mergeDomainGroups(
    visible,
    deps.getDescriptors?.() ?? [],
    DEFAULT_DOMAIN_GROUPS,
    { t, isOperable: (record) => record.enabled !== false && operableNames.has(record.serverName) },
  );
  const readObserved = () => {
    if (typeof deps.readObservedNames !== 'function') {
      throw new Error(t('Host 工具名称读取接口不可用'));
    }
    const names = deps.readObservedNames();
    if (!Array.isArray(names)) throw new Error(t('Host 工具名称读取结果格式不兼容'));
    return names.filter((name) => typeof name === 'string' && name);
  };
  const notifyChanged = () => {
    try {
      deps.onToolsChanged?.();
    } catch (error) {
      logger?.warn?.('mcp slash tools-change notify failed: ' + errorMessage(error));
    }
  };

  function formatStatus(status, records, groups, observed) {
    const uncertain = Boolean(status.partial || status.restrictionPending || status.statusUnavailable);
    const allowedByKey = toolsByConnection(records, observed, isToolAllowed);
    const activeByKey = new Map();
    for (const item of Array.isArray(status.active) ? status.active : []) {
      if (!item || typeof item.connectionKey !== 'string' || typeof item.publicName !== 'string') continue;
      if (!activeByKey.has(item.connectionKey)) activeByKey.set(item.connectionKey, new Set());
      activeByKey.get(item.connectionKey).add(item.publicName);
    }
    const lines = [];
    lines.push(uncertain ? t('当前会话 MCP 工具状态未确认') : t('当前会话 MCP 工具：已激活 {activeCount} 个（授权上限 {minutes} 分钟）', {
      activeCount: status.activeCount ?? 0,
      minutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
    }));
    if (status.statusUnavailable) lines.push(t('无法确认会话工具 schema 遮罩是否同步'));
    else if (uncertain) lines.push(t('会话工具 schema 遮罩尚未同步，状态仅部分完成'));
    lines.push(t('领域组（{count}）：{groups}', {
      count: groups.length,
      groups: groups.length
        ? groups.map((group) => {
            const usable = group.servers.length ? group.servers.join('、') : t('无可用');
            const unavailable = (group.unavailableMembers ?? []).map((member) => member.serverName + '（' + (
              member.reason === 'disabled' ? t('已停用') : member.reason === 'missing' ? t('缺失') : t('不可用')
            ) + '）');
            return group.alias + '（' + usable + (unavailable.length ? '；' + t('不可用：{items}', { items: unavailable.join('、') }) : '') + '）';
          }).join('；')
        : t('无'),
    }));
    lines.push(t('连接（{count}）：', { count: records.length }));
    if (records.length === 0) {
      lines.push(t('无'));
      return lines.join('\n');
    }
    for (const record of records) {
      const names = allowedByKey.get(record.key) ?? [];
      const mode = normalizeInjectionMode(record.injectionMode, { t });
      let state;
      if (mode === 'always') {
        state = t('[常驻]');
      } else if (uncertain) {
        state = t('[会话·状态未确认]');
      } else {
        const activeNames = activeByKey.get(record.key) ?? new Set();
        const activeCount = names.filter((name) => activeNames.has(name)).length;
        state = activeCount > 0
          ? t('[会话·已开 {active}/{total}]', { active: activeCount, total: names.length })
          : t('[会话·未开]');
      }
      const label = record.name && record.name !== record.serverName
        ? record.serverName + '（' + record.name + '）'
        : record.serverName;
      lines.push(label + ' ' + state);
    }
    return lines.join('\n');
  }

  function handleList(agent) {
    try {
      const visible = visibleRecords(agent);
      const records = accessibleRecords(visible);
      const status = sessionInjection.status(agent);
      const observed = readObserved();
      const uncertain = Boolean(status.partial || status.restrictionPending || status.statusUnavailable);
      const groups = groupsFor(visible, operableServerNames(records, observed, uncertain));
      return { kind: status.partial || status.restrictionPending || status.statusUnavailable ? 'error' : 'success', text: formatStatus(status, records, groups, observed) };
    } catch (error) {
      return { kind: 'error', text: t('无法读取当前会话 MCP 状态：{error}', { error: errorMessage(error) }) };
    }
  }

  function handleActivate(tokens, agent) {
    const visible = visibleRecords(agent);
    const records = accessibleRecords(visible);
    let observed;
    try {
      sessionInjection.status(agent);
      observed = readObserved();
    } catch (error) {
      return { kind: 'error', text: t('无法读取当前会话 MCP 状态：{error}', { error: errorMessage(error) }) };
    }
    const groups = groupsFor(visible, operableServerNames(records, observed));
    const { targets, unknown } = resolveMcpTargets(tokens, groups, records);
    if (unknown.length > 0) {
      return { kind: 'error', text: t('未找到连接或领域组：{targets}', { targets: unknown.join('、') }) };
    }
    if (targets.length === 0) {
      return { kind: 'error', text: t('没有可操作的目标连接') };
    }
    const allowedByKey = toolsByConnection(records, observed, isToolAllowed);
    const activated = [];
    const skippedAlways = [];
    const noTools = [];
    const failed = [];
    let partial = false;
    let statusUnavailable = false;
    for (const record of targets) {
      let mode;
      try {
        mode = normalizeInjectionMode(record.injectionMode, { t });
      } catch (error) {
        failed.push({ server: record.serverName, error: errorMessage(error) });
        continue;
      }
      if (mode !== 'session') {
        skippedAlways.push(record.serverName);
        continue;
      }
      const publicNames = allowedByKey.get(record.key) ?? [];
      if (publicNames.length === 0) {
        noTools.push(record.serverName);
        continue;
      }
      try {
        const expectedRevision = sessionInjection.status(agent).revision;
        const result = sessionInjection.activate(agent, {
          connectionKey: record.key,
          publicNames,
          ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
          expectedRevision,
          confirmed: true,
        });
        partial ||= Boolean(result?.partial || result?.restrictionPending);
        statusUnavailable ||= Boolean(result?.statusUnavailable);
        activated.push({ server: record.serverName, count: publicNames.length });
        if (partial) break;
      } catch (error) {
        failed.push({ server: record.serverName, error: errorMessage(error) });
      }
    }
    if (activated.length > 0) notifyChanged();
    const items = activated.map((item) => t('{server}（{count} 个工具）', {
      server: item.server,
      count: item.count,
    })).join('、');
    const parts = [partial ? t('当前会话激活记录已更新：{items}', { items: items || t('无') }) : t('已为当前会话激活（最长 {minutes} 分钟）：{items}', {
      minutes: DEFAULT_SESSION_TOOL_TTL_MINUTES,
      items: items || t('无'),
    })];
    if (skippedAlways.length > 0) {
      parts.push(t('常驻跳过：{items}', { items: skippedAlways.join('、') }));
    }
    if (noTools.length > 0) {
      parts.push(t('未找到已观测工具：{items}', { items: noTools.join('、') }));
    }
    if (failed.length > 0) {
      parts.push(t('失败：{items}', {
        items: failed.map((item) => t('{server}（{error}）', {
          server: item.server,
          error: item.error,
        })).join('、'),
      }));
    }
    if (partial) parts.push(statusUnavailable ? t('会话激活记录已更新，但无法确认状态和 schema 遮罩是否同步；请勿重复激活') : t('会话激活记录已更新，但 schema 遮罩尚未同步，工具可见性未完全生效'));
    return {
      kind: partial || failed.length > 0 || (activated.length === 0 && skippedAlways.length === 0) ? 'error' : 'success',
      text: parts.join('；'),
    };
  }

  function handleDrop(tokens, agent) {
    if (tokens.length === 0) {
      try {
        const current = sessionInjection.status(agent);
        if ((current.activeCount ?? 0) === 0) {
          if (current.partial || current.restrictionPending) return { kind: 'error', text: t('没有匹配的激活项，但 schema 遮罩尚未同步；状态仅部分完成') };
          return { kind: 'success', text: t('当前会话没有已激活的 MCP 工具') };
        }
        const result = sessionInjection.deactivate(agent, { expectedRevision: current.revision });
        if (result?.changed) notifyChanged();
        return {
          kind: result?.partial || result?.restrictionPending ? 'error' : 'success',
          text: result?.statusUnavailable
            ? (result?.changed ? t('执行授权已撤销，但无法确认状态和 schema 遮罩是否同步；请勿重复撤销') : t('没有匹配的激活项，但无法确认状态和 schema 遮罩是否同步'))
            : (result?.partial || result?.restrictionPending ? (result?.changed ? t('执行授权已撤销，但 schema 遮罩尚未同步；撤销仅部分完成') : t('没有匹配的激活项，但 schema 遮罩尚未同步；状态仅部分完成')) + '；' : '') + t('已撤销当前会话 MCP 激活：剩余 {count} 个工具', {
            count: result?.activeCount ?? result?.active?.length ?? 0,
          }),
        };
      } catch (error) {
        return { kind: 'error', text: t('无法撤销当前会话 MCP 激活：{error}', { error: errorMessage(error) }) };
      }
    }
    const visible = visibleRecords(agent);
    const records = accessibleRecords(visible);
    const enabledNames = new Set(records.map((record) => record.serverName));
    const groups = groupsFor(visible, enabledNames);
    const { targets, unknown } = resolveMcpTargets(tokens, groups, records);
    if (unknown.length > 0) {
      return { kind: 'error', text: t('未找到连接或领域组：{targets}', { targets: unknown.join('、') }) };
    }
    if (targets.length === 0) {
      return { kind: 'error', text: t('没有可操作的目标连接') };
    }
    const changed = [];
    const unchanged = [];
    const failed = [];
    let partial = false;
    let statusUnavailable = false;
    let remaining = 0;
    let sawResult = false;
    for (const record of targets) {
      try {
        const expectedRevision = sessionInjection.status(agent).revision;
        const result = sessionInjection.deactivate(agent, {
          connectionKey: record.key,
          expectedRevision,
        });
        partial ||= Boolean(result?.partial || result?.restrictionPending);
        statusUnavailable ||= Boolean(result?.statusUnavailable);
        if (typeof result?.activeCount === 'number') {
          remaining = result.activeCount;
          sawResult = true;
        }
        if (result?.changed) changed.push(record.serverName);
        else unchanged.push(record.serverName);
        if (partial) break;
      } catch (error) {
        failed.push({ server: record.serverName, error: errorMessage(error) });
      }
    }
    if (changed.length > 0) notifyChanged();
    if (!sawResult && !statusUnavailable) {
      try {
        remaining = sessionInjection.status(agent).activeCount ?? 0;
      } catch {}
    }
    const parts = [
      t('已撤销当前会话 MCP 激活：{items}', { items: changed.length > 0 ? changed.join('、') : t('无') }),
      ...(statusUnavailable ? [] : [t('剩余 {count} 个激活工具', { count: remaining })]),
    ];
    if (unchanged.length > 0) {
      parts.push(t('没有需要撤销的激活：{items}', { items: unchanged.join('、') }));
    }
    if (failed.length > 0) {
      parts.push(t('失败：{items}', {
        items: failed.map((item) => t('{server}（{error}）', {
          server: item.server,
          error: item.error,
        })).join('、'),
      }));
    }
    if (partial) parts.push(statusUnavailable
      ? (changed.length > 0 ? t('执行授权已撤销，但无法确认状态和 schema 遮罩是否同步；请勿重复撤销') : t('没有匹配的激活项，但无法确认状态和 schema 遮罩是否同步'))
      : (changed.length > 0 ? t('执行授权已撤销，但 schema 遮罩尚未同步；撤销仅部分完成') : t('没有匹配的激活项，但 schema 遮罩尚未同步；状态仅部分完成')));
    return { kind: failed.length > 0 || partial ? 'error' : 'success', text: parts.join('；') };
  }

  const definition = {
    name: 'mcp',
    description: t('查看当前会话 MCP 状态，或按连接/领域组激活与撤销工具'),
    input: { hint: t('[server|@领域...] | drop [server...]') },
    handler: async (invocation = {}) => {
      const { rawInput, agent } = invocation;
      if (!agent) return { kind: 'error', text: t('缺少 Agent 会话上下文') };
      const tokens = parseMcpCommandTokens(rawInput);
      if (tokens.length === 0) return handleList(agent);
      if (tokens[0] === 'drop') return handleDrop(tokens.slice(1), agent);
      return handleActivate(tokens, agent);
    },
  };

  let cleanup = null;
  try {
    const scoped = ctx.inject(['commands'], (scope) => {
      if (typeof scope?.effect !== 'function' || typeof scope?.commands?.register !== 'function') {
        logger?.warn?.(t('mcp-connector /mcp 命令未挂载: commands 服务不可用'));
        return undefined;
      }
      return scope.effect(() => {
        let disposeCommand;
        try {
          disposeCommand = scope.commands.register(definition);
        } catch (error) {
          logger?.warn?.(t('mcp-connector /mcp 命令未挂载: {error}', { error: errorMessage(error) }));
          return () => {};
        }
        return () => {
          try {
            disposeCommand?.();
          } catch (error) {
            logger?.warn?.('mcp slash command dispose failed: ' + errorMessage(error));
          }
        };
      }, 'mcp-connector.slash-mcp()');
    });
    cleanup = typeof scoped === 'function' ? scoped : null;
  } catch (error) {
    logger?.warn?.(t('mcp-connector /mcp 命令未挂载: {error}', { error: errorMessage(error) }));
  }
  return () => {
    if (!cleanup) return;
    const dispose = cleanup;
    cleanup = null;
    try {
      dispose();
    } catch (error) {
      logger?.warn?.('mcp slash command cleanup failed: ' + errorMessage(error));
    }
  };
}
